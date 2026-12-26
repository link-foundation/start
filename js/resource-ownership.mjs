/** Track direct acquisitions through ESLint bindings, including cleanup closures. */
function name(callee) {
  return callee.type === 'MemberExpression'
    ? callee.property.name
    : callee.name;
}

function inCleanup(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.parent?.finalizer === parent) {
      return true;
    }
    if (parent.type.includes('Function')) {
      // A returned sink exposes its own explicit close operation.
      const method = parent.parent;
      return (
        method.type === 'Property' &&
        method.key.name === 'close' &&
        method.parent.parent.type === 'ReturnStatement'
      );
    }
  }
  return false;
}

function bindingOf(source, id) {
  if (id?.type === 'Identifier') {
    for (let scope = source.getScope(id); scope; scope = scope.upper) {
      const binding = scope.set.get(id.name);
      if (binding) {
        return binding;
      }
    }
  }
  return null;
}

function released(id, kind, acquisition, source) {
  const parent = id.parent;
  if (kind === 'addEventListener') {
    const target = acquisition.callee.object;
    const owner = parent.callee?.object;
    return (
      parent.type === 'CallExpression' &&
      name(parent.callee) === 'removeEventListener' &&
      parent.arguments[0]?.value === 'abort' &&
      parent.arguments[1] === id &&
      owner?.name === target?.name &&
      bindingOf(source, owner) === bindingOf(source, target) &&
      inCleanup(parent)
    );
  }
  // An idempotent close can move the descriptor into a const before
  // clearing the shared binding. Follow that single ownership transfer.
  if (
    kind === 'openSync' &&
    parent.type === 'VariableDeclarator' &&
    parent.init === id &&
    parent.parent.kind === 'const' &&
    inCleanup(parent)
  ) {
    return bindingOf(source, parent.id)?.references.some(
      ({ identifier }) =>
        identifier.parent.type === 'CallExpression' &&
        name(identifier.parent.callee) === 'closeSync' &&
        identifier.parent.arguments[0] === identifier &&
        inCleanup(identifier)
    );
  }
  if (kind === 'open') {
    return (
      parent.type === 'MemberExpression' &&
      parent.object === id &&
      name(parent) === 'close' &&
      parent.parent.type === 'CallExpression' &&
      inCleanup(parent)
    );
  }
  if (kind === 'spawn') {
    if (parent.type === 'ReturnStatement') {
      return true;
    }
    if (parent.type !== 'MemberExpression' || parent.object !== id) {
      return false;
    }
    const call = parent.parent;
    return (
      (name(parent) === 'exited' && call.type !== 'ExpressionStatement') ||
      (call.type === 'CallExpression' &&
        (['onExit', 'kill'].includes(name(parent)) ||
          (name(parent) === 'unref' &&
            acquisition.arguments.some((arg) =>
              arg.properties?.some(
                (prop) =>
                  prop.key?.name === 'detached' && prop.value.value === true
              )
            )) ||
          (['once', 'on'].includes(name(parent)) &&
            ['exit', 'close'].includes(call.arguments[0]?.value))))
    );
  }
  const close = kind === 'openSync' ? 'closeSync' : 'clearInterval';
  return (
    parent.type === 'CallExpression' &&
    name(parent.callee) === close &&
    parent.arguments[0] === id &&
    inCleanup(parent)
  );
}

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      open: 'Close the awaited file handle in finally.',
      addEventListener:
        'Remove the abort listener from the same signal in finally.',
      openSync: 'Close this descriptor with closeSync in finally.',
      setInterval: 'Clear this interval with clearInterval in finally.',
      spawn:
        'Observe child completion, arrange shutdown or transfer ownership to the caller.',
    },
  },
  create(context) {
    const source = context.sourceCode;
    return {
      CallExpression(node) {
        const imported = bindingOf(source, node.callee)?.defs[0]?.node.imported;
        const kind = imported?.name ?? name(node.callee);
        let expression = node;
        if (
          kind === 'open' &&
          node.parent.type === 'AwaitExpression' &&
          (node.callee.object?.property?.name === 'promises' ||
            node.callee.object?.name === 'fs' ||
            imported?.name === 'open')
        ) {
          expression = node.parent;
        } else if (
          kind === 'addEventListener' &&
          node.arguments[0]?.value === 'abort' &&
          node.callee.object?.type === 'Identifier'
        ) {
          expression = node;
        } else if (!['openSync', 'setInterval', 'spawn'].includes(kind)) {
          return;
        }
        while (expression.parent.type === 'ConditionalExpression') {
          expression = expression.parent;
        }
        const parent = expression.parent;
        if (
          kind === 'openSync' &&
          parent.type === 'CallExpression' &&
          name(parent.callee) === 'closeSync' &&
          parent.arguments[0] === expression
        ) {
          return;
        }
        if (kind === 'spawn' && parent.type === 'ReturnStatement') {
          return;
        }
        const id =
          kind === 'addEventListener'
            ? node.arguments[1]
            : parent.type === 'VariableDeclarator'
              ? parent.id
              : parent.left;
        const binding = bindingOf(source, id);
        if (
          binding?.references.some(
            ({ identifier }) =>
              identifier.range[0] > node.range[1] &&
              released(identifier, kind, node, source)
          )
        ) {
          return;
        }
        context.report({ node, messageId: kind });
      },
    };
  },
};
