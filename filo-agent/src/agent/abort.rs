use std::io;

use tokio::sync::watch;

pub(super) async fn requested(cancel: &mut watch::Receiver<bool>) {
    let _ = cancel.wait_for(|value| *value).await;
}

pub(super) fn check(cancel: &watch::Receiver<bool>) -> io::Result<()> {
    if *cancel.borrow() {
        return Err(io::Error::other("Turn was aborted"));
    }
    Ok(())
}
