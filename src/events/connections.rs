//! Keeping track of each device's open WebSockets, so one device can't
//! hold an unlimited number of them.
//!
//! When a device opens one more than it's allowed, its **oldest** one is
//! closed rather than the new one refused. A phone that switched networks
//! often still has a dead connection the host hasn't noticed yet, and its
//! reconnect shouldn't be turned away because of it.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub struct ConnectionRegistry {
    next_id: AtomicU64,
    /// Device ID → its open connections, oldest first.
    by_device: Mutex<HashMap<String, Vec<OpenConnection>>>,
}

struct OpenConnection {
    id: u64,
    /// Cancelled to close the connection.
    close: CancellationToken,
}

/// Held by an open WebSocket. Dropping it removes the connection from the
/// registry.
pub struct ConnectionTicket {
    id: u64,
    device_id: String,
    close: CancellationToken,
    registry: Arc<ConnectionRegistry>,
}

impl ConnectionTicket {
    /// Resolves when a newer connection from the same device replaced this
    /// one.
    pub async fn replaced(&self) {
        self.close.cancelled().await;
    }
}

impl Drop for ConnectionTicket {
    fn drop(&mut self) {
        let mut by_device = self.registry.by_device.lock().unwrap();
        if let Some(connections) = by_device.get_mut(&self.device_id) {
            connections.retain(|connection| connection.id != self.id);
            if connections.is_empty() {
                by_device.remove(&self.device_id);
            }
        }
    }
}

impl ConnectionRegistry {
    /// Record a new connection for `device_id`, closing its oldest ones if
    /// it would have more than `max_per_device`.
    pub fn open(self: &Arc<Self>, device_id: &str, max_per_device: usize) -> ConnectionTicket {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let close = CancellationToken::new();

        let mut by_device = self.by_device.lock().unwrap();
        let connections = by_device.entry(device_id.to_owned()).or_default();
        while connections.len() >= max_per_device.max(1) {
            let oldest = connections.remove(0);
            oldest.close.cancel();
        }
        connections.push(OpenConnection {
            id,
            close: close.clone(),
        });

        ConnectionTicket {
            id,
            device_id: device_id.to_owned(),
            close,
            registry: Arc::clone(self),
        }
    }

    /// How many connections a device has open.
    pub fn count_for(&self, device_id: &str) -> usize {
        let by_device = self.by_device.lock().unwrap();
        by_device.get(device_id).map_or(0, Vec::len)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_oldest_connection_makes_room_for_a_new_one() {
        let registry = Arc::new(ConnectionRegistry::default());
        let first = registry.open("dev_a", 2);
        let second = registry.open("dev_a", 2);
        let other_device = registry.open("dev_b", 2);
        assert!(!first.close.is_cancelled());

        let third = registry.open("dev_a", 2);
        assert!(first.close.is_cancelled(), "oldest closed");
        assert!(!second.close.is_cancelled());
        assert!(!third.close.is_cancelled());
        assert!(
            !other_device.close.is_cancelled(),
            "other devices untouched"
        );
        assert_eq!(registry.count_for("dev_a"), 2);

        drop(first); // Already gone from the registry; dropping changes nothing.
        assert_eq!(registry.count_for("dev_a"), 2);
        drop(second);
        drop(third);
        assert_eq!(registry.count_for("dev_a"), 0);
    }
}
