//! Where Remote Control may listen, and whom it accepts a connection from.
//!
//! The listener binds one address, of the desk's own, inside a private block: RFC 1918, the
//! 100.64.0.0/10 range tailnets use, or an IPv6 unique local address (fc00::/7). Never the
//! unspecified address, a loopback, link-local or public one. It accepts a connection only from a
//! source in the same private block, and never from one of the desk's own addresses, which is
//! where a local proxy's connections (a router forward, Tailscale `serve` or Funnel) come from.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// A private block: its first address and its prefix length.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Block {
    pub base: IpAddr,
    pub prefix: u8,
}

impl Block {
    const fn v4(a: u8, b: u8, prefix: u8) -> Self {
        Block {
            base: IpAddr::V4(Ipv4Addr::new(a, b, 0, 0)),
            prefix,
        }
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        match (self.base, canonical(ip)) {
            (IpAddr::V4(base), IpAddr::V4(ip)) => {
                let mask = u32::MAX
                    .checked_shl(32 - u32::from(self.prefix))
                    .unwrap_or(0);
                u32::from(base) & mask == u32::from(ip) & mask
            }
            (IpAddr::V6(base), IpAddr::V6(ip)) => {
                let mask = u128::MAX
                    .checked_shl(128 - u32::from(self.prefix))
                    .unwrap_or(0);
                u128::from(base) & mask == u128::from(ip) & mask
            }
            _ => false,
        }
    }
}

impl std::fmt::Display for Block {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", self.base, self.prefix)
    }
}

/// The blocks the listener may bind in and accept sources from.
pub const PRIVATE_BLOCKS: [Block; 5] = [
    Block::v4(10, 0, 8),
    Block::v4(172, 16, 12),
    Block::v4(192, 168, 16),
    // Carrier-grade NAT space, which Tailscale uses for tailnet addresses.
    Block::v4(100, 64, 10),
    Block {
        base: IpAddr::V6(Ipv6Addr::new(0xfc00, 0, 0, 0, 0, 0, 0, 0)),
        prefix: 7,
    },
];

/// An IPv4 address carried in IPv6 (`::ffff:a.b.c.d`) is the IPv4 address.
pub fn canonical(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
        v4 => v4,
    }
}

/// The private block an address is in, if any.
pub fn private_block(ip: IpAddr) -> Option<Block> {
    let ip = canonical(ip);
    PRIVATE_BLOCKS.iter().copied().find(|b| b.contains(ip))
}

/// Whether the listener may bind `address`, given the desk's own addresses. The reason when not.
pub fn check_bind(address: IpAddr, own: &[IpAddr]) -> Result<Block, String> {
    let address = canonical(address);
    if address.is_unspecified() {
        return Err(format!(
            "{address} would listen on every network; choose your private network's address"
        ));
    }
    if address.is_loopback() {
        return Err(format!(
            "{address} is this computer's loopback address; a phone cannot reach it"
        ));
    }
    let Some(block) = private_block(address) else {
        return Err(format!(
            "{address} is not on a private network (a tailnet, WireGuard or a home network's \
             private range); Remote Control never listens on a public address"
        ));
    };
    if !own.iter().any(|o| canonical(*o) == address) {
        return Err(format!("{address} is not one of this computer's addresses"));
    }
    Ok(block)
}

/// Who may connect: a source in `block`, and none of the desk's own addresses.
#[derive(Clone, Debug)]
pub struct SourcePolicy {
    pub(crate) block: Block,
    pub(crate) own: Vec<IpAddr>,
}

/// Why a connection was refused before anything was read from it.
#[derive(Debug, PartialEq, Eq)]
pub enum SourceRefusal {
    OutsideRange,
    FromTheDesk,
}

impl SourcePolicy {
    /// The desk's own addresses always include the loopbacks, whatever the interface list says.
    pub fn new(block: Block, mut own: Vec<IpAddr>) -> Self {
        own.push(IpAddr::V4(Ipv4Addr::LOCALHOST));
        own.push(IpAddr::V6(Ipv6Addr::LOCALHOST));
        SourcePolicy { block, own }
    }

    pub fn check(&self, source: IpAddr) -> Result<(), SourceRefusal> {
        let source = canonical(source);
        if self.own.iter().any(|o| canonical(*o) == source) {
            return Err(SourceRefusal::FromTheDesk);
        }
        if !self.block.contains(source) || source.is_unspecified() {
            return Err(SourceRefusal::OutsideRange);
        }
        Ok(())
    }
}

/// The desk's own addresses, on every interface, loopbacks included.
pub fn own_addresses() -> Vec<IpAddr> {
    if_addrs::get_if_addrs()
        .map(|list| list.into_iter().map(|i| canonical(i.ip())).collect())
        .unwrap_or_default()
}

/// The desk's addresses the listener could bind, for Settings to offer.
pub fn bindable(own: &[IpAddr]) -> Vec<IpAddr> {
    let mut out: Vec<IpAddr> = own
        .iter()
        .copied()
        .filter(|ip| check_bind(*ip, own).is_ok())
        .collect();
    out.sort();
    out.dedup();
    out
}

/// A host name the phone can trust a certificate for: letters, digits, hyphens and dots, not an
/// IP address. Lower-cased.
pub fn check_name(name: &str) -> Result<String, String> {
    let name = name.trim().trim_end_matches('.').to_ascii_lowercase();
    if name.parse::<IpAddr>().is_ok() {
        return Err(
            "Remote Control needs a host name, not an IP address: passkeys and \
                    certificates are for names"
                .into(),
        );
    }
    let label_ok = |l: &str| {
        !l.is_empty()
            && l.len() <= 63
            && !l.starts_with('-')
            && !l.ends_with('-')
            && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    };
    if name.len() > 253 || !name.contains('.') || !name.split('.').all(label_ok) {
        return Err(format!(
            "{name:?} is not a host name such as desk.example.ts.net"
        ));
    }
    Ok(name)
}

/// The authority the phone must address (`Host`), and the origin its page has (`Origin`).
#[derive(Clone, Debug)]
pub struct Endpoint {
    pub name: String,
    pub port: u16,
}

impl Endpoint {
    pub fn origin(&self) -> String {
        if self.port == 443 {
            format!("https://{}", self.name)
        } else {
            format!("https://{}:{}", self.name, self.port)
        }
    }

    /// Whether a `Host` header names this endpoint. The port may be left out only where it is 443.
    pub fn host_matches(&self, host: &str) -> bool {
        let host = host.trim().to_ascii_lowercase();
        let (name, port) = match host.rsplit_once(':') {
            Some((name, port)) => match port.parse::<u16>() {
                Ok(port) => (name.to_owned(), port),
                Err(_) => return false,
            },
            None => (host.clone(), 443),
        };
        name == self.name && port == self.port
    }

    /// Whether an `Origin` header is the endpoint's own page.
    pub fn origin_matches(&self, origin: &str) -> bool {
        let origin = origin.trim().to_ascii_lowercase();
        origin == self.origin() || (self.port == 443 && origin == format!("{}:443", self.origin()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn binding_refuses_everything_but_a_private_address_of_the_desk() {
        let own = vec![
            ip("100.101.102.103"),
            ip("192.168.1.20"),
            ip("127.0.0.1"),
            ip("8.8.4.4"),
        ];
        assert!(check_bind(ip("100.101.102.103"), &own).is_ok());
        assert!(check_bind(ip("192.168.1.20"), &own).is_ok());
        for refused in [
            "0.0.0.0",
            "::",
            "127.0.0.1",
            "::1",
            "8.8.4.4",
            "100.128.0.1",
            "169.254.1.1",
        ] {
            assert!(check_bind(ip(refused), &own).is_err(), "{refused}");
        }
        // Private, but not the desk's.
        assert!(check_bind(ip("10.0.0.9"), &own).is_err());
        // Mapped IPv4 is the IPv4 address.
        assert!(check_bind(ip("::ffff:0.0.0.0"), &own).is_err());
        assert!(check_bind(ip("::ffff:8.8.4.4"), &own).is_err());
    }

    #[test]
    fn private_blocks() {
        assert_eq!(private_block(ip("100.64.0.1")).unwrap().prefix, 10);
        assert_eq!(private_block(ip("100.127.255.255")).unwrap().prefix, 10);
        assert!(private_block(ip("100.128.0.0")).is_none());
        assert!(private_block(ip("172.32.0.1")).is_none());
        assert_eq!(private_block(ip("172.31.0.1")).unwrap().prefix, 12);
        assert_eq!(private_block(ip("fd7a:115c:a1e0::1")).unwrap().prefix, 7);
        assert!(private_block(ip("2001:db8::1")).is_none());
        assert!(private_block(ip("fe80::1")).is_none());
    }

    #[test]
    fn sources_outside_the_range_or_from_the_desk_are_refused() {
        let own = vec![ip("100.101.102.103"), ip("192.168.1.20")];
        let policy = SourcePolicy::new(private_block(ip("100.101.102.103")).unwrap(), own);
        assert_eq!(policy.check(ip("100.90.1.2")), Ok(()));
        assert_eq!(policy.check(ip("::ffff:100.90.1.2")), Ok(()));
        assert_eq!(
            policy.check(ip("8.8.8.8")),
            Err(SourceRefusal::OutsideRange)
        );
        assert_eq!(
            policy.check(ip("192.168.1.7")),
            Err(SourceRefusal::OutsideRange)
        );
        assert_eq!(
            policy.check(ip("100.101.102.103")),
            Err(SourceRefusal::FromTheDesk)
        );
        assert_eq!(
            policy.check(ip("192.168.1.20")),
            Err(SourceRefusal::FromTheDesk)
        );
        assert_eq!(
            policy.check(ip("127.0.0.1")),
            Err(SourceRefusal::FromTheDesk)
        );
        assert_eq!(policy.check(ip("::1")), Err(SourceRefusal::FromTheDesk));
    }

    #[test]
    fn names() {
        assert_eq!(
            check_name("Desk.Example.ts.net.").unwrap(),
            "desk.example.ts.net"
        );
        for bad in [
            "100.64.0.1",
            "localhost",
            "a..b",
            "-a.b",
            "a b.c",
            "",
            "fd00::1",
        ] {
            assert!(check_name(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn host_and_origin() {
        let e = Endpoint {
            name: "desk.example.ts.net".into(),
            port: 8743,
        };
        assert!(e.host_matches("desk.example.ts.net:8743"));
        assert!(e.host_matches("DESK.example.ts.net:8743"));
        assert!(!e.host_matches("desk.example.ts.net"));
        assert!(!e.host_matches("100.64.0.1:8743"));
        assert!(!e.host_matches("evil.example:8743"));
        assert!(e.origin_matches("https://desk.example.ts.net:8743"));
        assert!(!e.origin_matches("http://desk.example.ts.net:8743"));
        assert!(!e.origin_matches("https://desk.example.ts.net"));
        assert!(!e.origin_matches("null"));
        let e = Endpoint {
            name: "desk.example.ts.net".into(),
            port: 443,
        };
        assert!(e.host_matches("desk.example.ts.net"));
        assert!(e.host_matches("desk.example.ts.net:443"));
        assert!(e.origin_matches("https://desk.example.ts.net"));
    }
}
