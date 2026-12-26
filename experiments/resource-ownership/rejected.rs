// Compile-only negative examples. Never run this program.
fn main() {
    let _lost = std::process::Command::new("unused").spawn().unwrap();
    std::mem::forget(String::from("lost"));
    let _ = async {};
    let _ = Box::leak(Box::new(1));
    let _ = String::new().leak();
    let _ = Vec::<u8>::new().leak();
}
