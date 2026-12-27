use super::*;

#[tokio::test]
async fn test_local_interfaces() -> Result<()> {
    let vnet = Arc::new(Net::new(None));
    let interfaces = vnet.get_interfaces().await;
    let ips = local_interfaces(
        &vnet,
        &None,
        &None,
        &[NetworkType::Udp4, NetworkType::Udp6],
        false,
    )
    .await;

    let ips_with_loopback = local_interfaces(
        &vnet,
        &None,
        &None,
        &[NetworkType::Udp4, NetworkType::Udp6],
        true,
    )
    .await;
    assert!(ips_with_loopback.is_superset(&ips));
    assert!(!ips.iter().any(|ip| ip.is_loopback()));
    assert!(ips_with_loopback.iter().any(|ip| ip.is_loopback()));
    log::info!(
        "interfaces: {interfaces:?}, ips: {ips:?}, ips_with_loopback: {ips_with_loopback:?}"
    );
    Ok(())
}

/// A STUN server that passes each request, with its number (from 1), to `reply`
/// and sends back the packets that it returns. Yields all received requests.
async fn stun_server<F>(reply: F) -> (SocketAddr, tokio::sync::mpsc::UnboundedReceiver<Message>)
where
    F: Fn(usize, &Message) -> Vec<Vec<u8>> + Send + 'static,
{
    let socket = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let addr = socket.local_addr().unwrap();
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut buf = vec![0_u8; MAX_MESSAGE_SIZE];
        for number in 1.. {
            let (n, from) = socket.recv_from(&mut buf).await.unwrap();
            let mut request = Message::new();
            request.raw = buf[..n].to_vec();
            request.decode().unwrap();
            for packet in reply(number, &request) {
                socket.send_to(&packet, from).await.unwrap();
            }
            if tx.send(request).is_err() {
                return;
            }
        }
    });
    (addr, rx)
}

fn binding_response(id: TransactionId, port: u16) -> Vec<u8> {
    let mut response = Message::new();
    let mapped = XorMappedAddress {
        ip: "203.0.113.7".parse().unwrap(),
        port,
    };
    response
        .build(&[Box::new(BINDING_SUCCESS), Box::new(id), Box::new(mapped)])
        .unwrap();
    response.raw
}

async fn client() -> Arc<dyn Conn + Send + Sync> {
    Arc::new(tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap())
}

#[tokio::test]
async fn test_stun_request_is_sent_again_when_lost() {
    let (server, mut requests) = stun_server(|number, request| match number {
        1 | 2 => vec![],
        _ => vec![binding_response(request.transaction_id, 4000)],
    })
    .await;

    let addr = get_xormapped_addr(&client().await, server, Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(addr.port, 4000);

    let first = requests.recv().await.unwrap();
    for _ in 0..2 {
        let again = requests.recv().await.unwrap();
        assert_eq!(again.transaction_id, first.transaction_id);
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(2500), requests.recv()).await.is_err(),
        "sent again after the response"
    );
}

#[tokio::test]
async fn test_stun_request_skips_other_packets() {
    let (server, _requests) = stun_server(|_, request| {
        let mut other = TransactionId::new();
        while other == request.transaction_id {
            other = TransactionId::new();
        }
        vec![
            b"not STUN".to_vec(),
            binding_response(other, 4001),
            binding_response(request.transaction_id, 4000),
        ]
    })
    .await;

    let addr = get_xormapped_addr(&client().await, server, Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(addr.port, 4000);
}

/// A socket whose first receive fails, as on Windows after an ICMP error.
struct FailsOnce(tokio::net::UdpSocket, std::sync::atomic::AtomicBool);

#[async_trait::async_trait]
impl Conn for FailsOnce {
    async fn connect(&self, _addr: SocketAddr) -> util::Result<()> {
        unreachable!()
    }
    async fn recv(&self, _buf: &mut [u8]) -> util::Result<usize> {
        unreachable!()
    }
    async fn recv_from(&self, buf: &mut [u8]) -> util::Result<(usize, SocketAddr)> {
        if !self.1.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return Err(std::io::Error::from(std::io::ErrorKind::ConnectionReset).into());
        }
        Ok(self.0.recv_from(buf).await?)
    }
    async fn send(&self, _buf: &[u8]) -> util::Result<usize> {
        unreachable!()
    }
    async fn send_to(&self, buf: &[u8], target: SocketAddr) -> util::Result<usize> {
        Ok(self.0.send_to(buf, target).await?)
    }
    fn local_addr(&self) -> util::Result<SocketAddr> {
        Ok(self.0.local_addr()?)
    }
    fn remote_addr(&self) -> Option<SocketAddr> {
        None
    }
    async fn close(&self) -> util::Result<()> {
        Ok(())
    }
    fn as_any(&self) -> &(dyn std::any::Any + Send + Sync) {
        self
    }
}

#[tokio::test]
async fn test_stun_request_continues_after_a_receive_error() {
    let (server, _requests) = stun_server(|number, request| match number {
        1 => vec![],
        _ => vec![binding_response(request.transaction_id, 4000)],
    })
    .await;
    let socket = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let conn: Arc<dyn Conn + Send + Sync> = Arc::new(FailsOnce(socket, false.into()));

    let addr = get_xormapped_addr(&conn, server, Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(addr.port, 4000);
}

#[tokio::test]
async fn test_stun_request_gives_up_at_the_deadline() {
    let (server, mut requests) = stun_server(|_, _| vec![]).await;

    let started = Instant::now();
    let result = get_xormapped_addr(&client().await, server, Duration::from_millis(2500)).await;
    assert!(result.is_err());
    let elapsed = started.elapsed();
    assert!(elapsed >= Duration::from_millis(2500) && elapsed < Duration::from_millis(4500));

    // At 0 ms, 500 ms and 1500 ms; the next one would be at 3500 ms.
    let mut count = 0;
    while requests.try_recv().is_ok() {
        count += 1;
    }
    assert_eq!(count, 3);
}
