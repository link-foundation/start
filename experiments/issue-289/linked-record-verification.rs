use start_command::execution_store::{ExecutionStore, ExecutionStoreOptions};
use std::{env, path::PathBuf};

fn main() {
    let mut args = env::args_os().skip(1);
    let app_folder = PathBuf::from(args.next().expect("execution store folder"));
    let uuid = args.next().expect("execution UUID");
    let store = ExecutionStore::with_options(ExecutionStoreOptions {
        app_folder: Some(app_folder),
        ..ExecutionStoreOptions::default()
    });
    let stored = store.get(uuid.to_str().expect("UTF-8 UUID")).unwrap();
    assert_eq!(stored.command, "echo original");
    println!("{:?}", store.verify_consistency());
}
