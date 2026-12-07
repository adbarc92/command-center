//! The operator's certificate: read from the two files they named, checked, and made into a TLS
//! 1.3-only server configuration.
//!
//! Refused: a key file anyone else may read or change; a certificate that does not name the
//! endpoint's host name, has expired or is not valid yet; anything that does not parse.

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio_rustls::rustls::crypto::ring;
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio_rustls::rustls::{version::TLS13, ServerConfig};

use super::perms;

/// Warned this long before the certificate expires.
pub const EXPIRY_WARNING: Duration = Duration::from_secs(14 * 24 * 60 * 60);

pub struct Certificate {
    pub config: Arc<ServerConfig>,
    /// Seconds since 1970.
    pub not_after: u64,
}

pub fn load(cert_path: &Path, key_path: &Path, name: &str) -> Result<Certificate, String> {
    if perms::open_to_others(key_path)? {
        return Err(format!(
            "the key file {} can be read by other users; make it readable by you alone",
            key_path.display()
        ));
    }
    let chain: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(cert_path)
        .map_err(|e| format!("cannot read the certificate {}: {e}", cert_path.display()))?
        .collect::<Result<_, _>>()
        .map_err(|e| format!("cannot read the certificate {}: {e}", cert_path.display()))?;
    let leaf = chain
        .first()
        .ok_or_else(|| format!("{} holds no certificate", cert_path.display()))?;
    let not_after = check_leaf(leaf, name, now_secs())?;
    let key = PrivateKeyDer::from_pem_file(key_path)
        .map_err(|e| format!("cannot read the key {}: {e}", key_path.display()))?;
    let config = ServerConfig::builder_with_provider(Arc::new(ring::default_provider()))
        .with_protocol_versions(&[&TLS13])
        .map_err(|e| e.to_string())?
        .with_no_client_auth()
        .with_single_cert(chain, key)
        .map_err(|e| format!("the certificate and key do not go together: {e}"))?;
    let mut config = config;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Certificate {
        config: Arc::new(config),
        not_after,
    })
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// The leaf names `name` and is valid at `now`. When it expires.
fn check_leaf(der: &CertificateDer<'_>, name: &str, now: u64) -> Result<u64, String> {
    let (_, cert) = x509_parser::parse_x509_certificate(der.as_ref())
        .map_err(|e| format!("the certificate does not parse: {e}"))?;
    let names: Vec<String> = cert
        .subject_alternative_name()
        .ok()
        .flatten()
        .map(|san| {
            san.value
                .general_names
                .iter()
                .filter_map(|n| match n {
                    x509_parser::extensions::GeneralName::DNSName(d) => {
                        Some(d.to_ascii_lowercase())
                    }
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();
    if !names.iter().any(|n| n == name) {
        return Err(format!(
            "the certificate is not for {name} (it names {})",
            if names.is_empty() {
                "no host".into()
            } else {
                names.join(", ")
            }
        ));
    }
    let validity = cert.validity();
    let not_before = u64::try_from(validity.not_before.timestamp()).unwrap_or(0);
    let not_after = u64::try_from(validity.not_after.timestamp()).unwrap_or(0);
    if now < not_before {
        return Err("the certificate is not valid yet".into());
    }
    if now >= not_after {
        return Err("the certificate has expired".into());
    }
    Ok(not_after)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::path::PathBuf;

    /// A self-signed certificate for `name`, and its key, written to a user-only folder.
    pub fn self_signed(name: &str) -> (PathBuf, PathBuf) {
        let dir = perms::tmp_dir("tls").join("certs");
        perms::make_user_only_dir(&dir).unwrap();
        let cert = rcgen::generate_simple_self_signed(vec![name.to_owned()]).unwrap();
        let (c, k) = (dir.join("cert.pem"), dir.join("key.pem"));
        perms::write_private(&c, cert.cert.pem().as_bytes()).unwrap();
        perms::write_private(&k, cert.signing_key.serialize_pem().as_bytes()).unwrap();
        (c, k)
    }

    #[test]
    fn a_certificate_for_the_name_loads_as_tls_1_3_only() {
        let (c, k) = self_signed("desk.example.ts.net");
        let loaded = load(&c, &k, "desk.example.ts.net").unwrap();
        assert!(loaded.not_after > now_secs());
        assert_eq!(loaded.config.alpn_protocols, vec![b"http/1.1".to_vec()]);
    }

    #[test]
    fn a_certificate_for_another_name_is_refused() {
        let (c, k) = self_signed("other.example.ts.net");
        let e = load(&c, &k, "desk.example.ts.net").err().unwrap();
        assert!(e.contains("not for desk.example.ts.net"), "{e}");
    }

    #[test]
    fn an_expired_certificate_is_refused() {
        let (c, k) = self_signed("desk.example.ts.net");
        let der = CertificateDer::pem_file_iter(&c)
            .unwrap()
            .next()
            .unwrap()
            .unwrap();
        let not_after = check_leaf(&der, "desk.example.ts.net", now_secs()).unwrap();
        let e = check_leaf(&der, "desk.example.ts.net", not_after)
            .err()
            .unwrap();
        assert!(e.contains("expired"), "{e}");
        let _ = k;
    }
}
