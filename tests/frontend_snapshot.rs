static BUNDLED: &str = include_str!(concat!(env!("OUT_DIR"), "/frontend_index.html"));
static EXPECTED: &str = include_str!("fixtures/frontend_snapshot.html");

#[test]
fn bundled_frontend_matches_fixture() {
    assert_eq!(
        BUNDLED.trim(),
        EXPECTED.trim(),
        "Bundled frontend template diverged from recorded snapshot"
    );
}

#[test]
fn frontend_bundle_does_not_include_fetch_debug_logging() {
    assert!(
        !BUNDLED.contains("Fetched payload"),
        "frontend bundle should not log fetched API payloads"
    );
}
