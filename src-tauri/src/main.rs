#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let args: Vec<String> = std::env::args().collect();
        if args.iter().any(|a| a == "--serve-ankiconnect") {
            let root = args
                .windows(2)
                .find(|w| w[0] == "--root")
                .map(|w| std::path::PathBuf::from(&w[1]))
                .or_else(|| std::env::var("AGENT_ANKI_ROOT").ok().map(std::path::PathBuf::from))
                .expect("--root or AGENT_ANKI_ROOT required");
            let port = args
                .windows(2)
                .find(|w| w[0] == "--port")
                .and_then(|w| w[1].parse::<u16>().ok());
            let key = args
                .windows(2)
                .find(|w| w[0] == "--api-key")
                .map(|w| w[1].clone());
            agent_anki_app_lib::serve_ankiconnect_blocking(root, port, key);
            return;
        }
    }
    agent_anki_app_lib::run()
}
