use std::path::PathBuf;

use chrono::{TimeZone, Utc};
use httpmock::prelude::*;
use rusqlite::Connection;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;
use warp::http::StatusCode;

use hoshiyomi::config::{Config, Mode};
use hoshiyomi::db::{self, StarFeedRow};
use hoshiyomi::feed;
use hoshiyomi::github::{GitHubApiError, GitHubClient};
use hoshiyomi::pipeline::poll_once;
use hoshiyomi::server::{self, AppState, SchedulerState};

#[tokio::test]
async fn github_client_returns_rate_limited_error() {
    let server = MockServer::start_async().await;

    server
        .mock_async(|when, then| {
            when.method(GET)
                .path("/users/alice/starred")
                .query_param("per_page", "100")
                .query_param("page", "1");
            then.status(403).header("Retry-After", "60");
        })
        .await;

    let config = Config {
        github_token: "test-token".into(),
        db_path: PathBuf::from("/tmp/ignored.db"),
        max_concurrency: 1,
        feed_length: 10,
        default_interval_minutes: 60,
        min_interval_minutes: 10,
        max_interval_minutes: 7 * 24 * 60,
        api_base_url: Url::parse(&server.base_url()).unwrap(),
        user_agent: "following-stars-rss-test".into(),
        timeout_secs: 5,
        mode: Mode::Once,
    };

    let client = GitHubClient::new(&config).unwrap();
    let err = client
        .fetch_starred("alice", None, None, None)
        .await
        .expect_err("expected rate limit error");

    match err {
        GitHubApiError::RateLimited(wait) => assert_eq!(wait.as_secs(), 60),
        other => panic!("expected rate limited error, got {other:?}"),
    }
}

#[tokio::test]
async fn github_client_treats_rate_limit_reset_as_rate_limited() {
    let server = MockServer::start_async().await;
    let reset_at = Utc::now().timestamp() + 60;

    server
        .mock_async(|when, then| {
            when.method(GET)
                .path("/users/alice/starred")
                .query_param("per_page", "100")
                .query_param("page", "1");
            then.status(403)
                .header("X-RateLimit-Remaining", "0")
                .header("X-RateLimit-Reset", reset_at.to_string());
        })
        .await;

    let config = Config {
        github_token: "test-token".into(),
        db_path: PathBuf::from("/tmp/ignored.db"),
        max_concurrency: 1,
        feed_length: 10,
        default_interval_minutes: 60,
        min_interval_minutes: 10,
        max_interval_minutes: 7 * 24 * 60,
        api_base_url: Url::parse(&server.base_url()).unwrap(),
        user_agent: "following-stars-rss-test".into(),
        timeout_secs: 5,
        mode: Mode::Once,
    };

    let client = GitHubClient::new(&config).unwrap();
    let err = client
        .fetch_starred("alice", None, None, None)
        .await
        .expect_err("expected reset-based rate limit error");

    match err {
        GitHubApiError::RateLimited(wait) => assert!(wait.as_secs() <= 60),
        other => panic!("expected rate limited error, got {other:?}"),
    }
}

#[tokio::test]
async fn github_client_retries_transient_star_failure() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let success_body = r#"[{"starred_at":"2025-10-18T04:15:00Z","repo":{"full_name":"rust-lang/rust","description":null,"html_url":"https://github.com/rust-lang/rust","language":"Rust","topics":[]}}]"#;
    let server = tokio::spawn(async move {
        for response in [
            "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n".to_string(),
            format!(
                concat!(
                    "HTTP/1.1 200 OK\r\n",
                    "Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{}"
                ),
                success_body.len(),
                success_body
            ),
        ] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buffer = [0u8; 1024];
            let _ = socket.read(&mut buffer).await.unwrap();
            socket.write_all(response.as_bytes()).await.unwrap();
        }
    });

    let config = Config {
        github_token: "test-token".into(),
        db_path: PathBuf::from("/tmp/ignored.db"),
        max_concurrency: 1,
        feed_length: 10,
        default_interval_minutes: 60,
        min_interval_minutes: 10,
        max_interval_minutes: 7 * 24 * 60,
        api_base_url: Url::parse(&format!("http://{addr}")).unwrap(),
        user_agent: "following-stars-rss-test".into(),
        timeout_secs: 5,
        mode: Mode::Once,
    };

    let client = GitHubClient::new(&config).unwrap();
    let outcome = client
        .fetch_starred("alice", None, None, None)
        .await
        .expect("transient 500 should be retried");

    match outcome {
        hoshiyomi::github::StarFetchOutcome::Modified { events, .. } => {
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].repo_full_name, "rust-lang/rust");
        }
        other => panic!("expected modified outcome, got {other:?}"),
    }
    server.await.unwrap();
}

#[tokio::test]
async fn poll_once_stops_fetching_more_users_after_rate_limit() {
    let temp = tempfile::NamedTempFile::new().unwrap();
    db::init(temp.path()).await.unwrap();
    let server = MockServer::start_async().await;

    server
        .mock_async(|when, then| {
            when.method(GET)
                .path("/user/following")
                .query_param("per_page", "100")
                .query_param("page", "1");
            then.status(200).json_body_obj(&serde_json::json!([
                {"login": "alice", "id": 1},
                {"login": "bob", "id": 2}
            ]));
        })
        .await;
    let alice = server
        .mock_async(|when, then| {
            when.method(GET)
                .path("/users/alice/starred")
                .query_param("per_page", "100")
                .query_param("page", "1");
            then.status(403).header("Retry-After", "0");
        })
        .await;
    let bob = server
        .mock_async(|when, then| {
            when.method(GET)
                .path("/users/bob/starred")
                .query_param("per_page", "100")
                .query_param("page", "1");
            then.status(200).json_body_obj(&serde_json::json!([]));
        })
        .await;

    let config = Config {
        github_token: "test-token".into(),
        db_path: temp.path().to_path_buf(),
        max_concurrency: 1,
        feed_length: 10,
        default_interval_minutes: 60,
        min_interval_minutes: 10,
        max_interval_minutes: 7 * 24 * 60,
        api_base_url: Url::parse(&server.base_url()).unwrap(),
        user_agent: "following-stars-rss-test".into(),
        timeout_secs: 5,
        mode: Mode::Once,
    };
    let client = Arc::new(GitHubClient::new(&config).unwrap());

    poll_once(&config, client).await.unwrap();

    assert_eq!(alice.hits_async().await, 1);
    assert_eq!(bob.hits_async().await, 0);
}

#[test]
fn feed_builder_includes_expected_fields() {
    let events = vec![StarFeedRow {
        login: "alice".into(),
        repo_full_name: "rust-lang/rust".into(),
        repo_description: Some("Rust programming language".into()),
        repo_language: Some("Rust".into()),
        repo_topics: vec!["compiler".into()],
        repo_html_url: "https://github.com/rust-lang/rust".into(),
        starred_at: Utc.with_ymd_and_hms(2025, 10, 18, 4, 15, 0).unwrap(),
        fetched_at: Utc.with_ymd_and_hms(2025, 10, 18, 4, 16, 0).unwrap(),
        user_activity_tier: Some("high".into()),
        ingest_sequence: 1,
    }];

    let xml = feed::build_feed(
        &events,
        Utc.with_ymd_and_hms(2025, 10, 18, 5, 0, 0).unwrap(),
    )
    .expect("feed build");

    assert!(xml.contains("GitHub Followings Stars"));
    assert!(xml.contains("alice starred rust-lang/rust"));
    assert!(xml.contains("github-star://alice/rust-lang/rust"));
    assert!(xml.contains("Rust programming language"));

    let html = feed::build_html(
        &events,
        Utc.with_ymd_and_hms(2025, 10, 18, 5, 0, 0).unwrap(),
        "",
    );
    assert!(html.contains("GitHub Followings Stars"));
    assert!(html.contains("id=\"search-input\""));
    assert!(html.contains("id=\"language-filter\""));
    assert!(html.contains("id=\"star-list\""));
}

#[tokio::test]
async fn server_routes_serve_feed_and_html() {
    let temp = tempfile::NamedTempFile::new().unwrap();
    db::init(temp.path()).await.unwrap();

    // Seed sample data
    let conn = Connection::open(temp.path()).unwrap();
    conn.execute(
        "INSERT INTO users (user_id, login, last_starred_at, last_fetched_at, etag, last_modified, fetch_interval_minutes, next_check_at)
         VALUES (1, 'alice', '2025-10-18T04:15:00Z', '2025-10-18T04:16:00Z', NULL, NULL, 60, '2025-10-18T05:16:00Z')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO stars (user_id, repo_full_name, repo_description, repo_html_url, starred_at, fetched_at)
         VALUES (1, 'rust-lang/rust', 'Rust programming language', 'https://github.com/rust-lang/rust', '2025-10-18T04:15:00Z', '2025-10-18T04:16:00Z')",
        [],
    )
    .unwrap();

    let config = Arc::new(Config {
        github_token: "token".into(),
        db_path: temp.path().to_path_buf(),
        max_concurrency: 1,
        feed_length: 10,
        default_interval_minutes: 60,
        min_interval_minutes: 10,
        max_interval_minutes: 7 * 24 * 60,
        api_base_url: Url::parse("https://api.github.com").unwrap(),
        user_agent: "following-stars-rss-test".into(),
        timeout_secs: 5,
        mode: Mode::Once,
    });

    let scheduler = Arc::new(SchedulerState::new(15));
    let state = Arc::new(AppState::new(config, scheduler, None, String::new()));
    let routes = server::routes(state);

    let feed_resp = warp::test::request().path("/feed.xml").reply(&routes).await;
    assert_eq!(feed_resp.status(), StatusCode::OK);
    assert_eq!(
        feed_resp.headers().get("content-type").unwrap(),
        "application/rss+xml"
    );
    let feed_body = String::from_utf8(feed_resp.body().to_vec()).unwrap();
    assert!(feed_body.contains("rust-lang/rust"));

    let html_resp = warp::test::request().path("/").reply(&routes).await;
    assert_eq!(html_resp.status(), StatusCode::OK);
    assert_eq!(
        html_resp.headers().get("content-type").unwrap(),
        "text/html; charset=utf-8"
    );
    let html_body = String::from_utf8(html_resp.body().to_vec()).unwrap();
    assert!(html_body.contains("GitHub Followings Stars"));
    assert!(html_body.contains("id=\"search-input\""));
    assert!(html_body.contains("id=\"activity-filter\""));
    assert!(html_body.contains("id=\"star-list\""));
}
