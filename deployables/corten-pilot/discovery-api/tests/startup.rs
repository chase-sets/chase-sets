use std::{
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

#[test]
fn the_service_refuses_to_listen_without_its_own_verified_login() {
    const DECOY: &str = "generic-platform-login-marker";
    const BAD_TARGET: &str = "invalid-dedicated-login-marker";

    for (target, expected_reason) in [(None, "MissingLogin"), (Some(" "), "MissingLogin"), (Some(BAD_TARGET), "LoginRefused")] {
        let mut command = Command::new(env!("CARGO_BIN_EXE_corten-discovery-api"));
        command
            .env("DATABASE_URL", DECOY)
            .env_remove("DISCOVERY_SUGGESTION_DATABASE_URL")
            .env("HOST", "127.0.0.1")
            .env("PORT", "0")
            .env("OBSERVABILITY_ENABLED", "false")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(target) = target {
            command.env("DISCOVERY_SUGGESTION_DATABASE_URL", target);
        }
        let mut service = command.spawn().expect("launch the suggestion service");
        let deadline = Instant::now() + Duration::from_secs(8);
        while service.try_wait().expect("check service exit").is_none() {
            if Instant::now() >= deadline {
                let _ = service.kill();
                let _ = service.wait();
                panic!("the service did not refuse startup within its login deadline");
            }
            thread::sleep(Duration::from_millis(10));
        }
        let output = service.wait_with_output().expect("read service startup output");
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty(), "the service announced a listener");
        let error = String::from_utf8(output.stderr).expect("UTF-8 startup error");
        assert!(error.contains(expected_reason));
        assert!(!error.contains(DECOY) && !error.contains(BAD_TARGET));
    }
}
