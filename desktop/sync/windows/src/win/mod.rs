//! The Cloud Files glue (Windows only): `cf` wraps cfapi, `register` the sync roots, `credentials` the Credential
//! Manager, `watch` the folder watcher, `session` one project's sync root, `service` the provider process and the
//! app's commands.

pub mod cf;
pub mod credentials;
pub mod register;
pub mod service;
pub mod session;
pub mod watch;
pub mod selftest;
