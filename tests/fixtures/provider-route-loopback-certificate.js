import { generateKeyPairSync, sign } from "node:crypto";

// Minimal DER for an ephemeral self-signed certificate. The fixture binds the
// server to loopback and passes this certificate explicitly to its TLS clients.
function der(tag, ...parts) {
  const contents = Buffer.concat(parts);
  const size = contents.length;
  if (size > 65535) throw new RangeError("Loopback fixture certificate is too large.");
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), contents]);
}

const sequence = (...items) => der(0x30, ...items);
const oid = hex => der(0x06, Buffer.from(hex, "hex"));
const text = (tag, value) => der(tag, Buffer.from(value));

export function makeLoopbackCertificate() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const sha256WithEcdsa = sequence(oid("2a8648ce3d040302"));
  const name = sequence(der(0x31, sequence(oid("550403"), text(0x0c, "provider-route-loopback-fixture.invalid"))));
  const validity = sequence(text(0x18, "20200101000000Z"), text(0x18, "20990101000000Z"));
  const loopbackSan = sequence(oid("551d11"), der(0x04, sequence(der(0x87, Buffer.from([127, 0, 0, 1])))));
  const signed = sequence(
    der(0xa0, der(0x02, Buffer.of(2))),
    der(0x02, Buffer.of(1)),
    sha256WithEcdsa,
    name,
    validity,
    name,
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(loopbackSan)),
  );
  const signature = sign("sha256", signed, privateKey);
  const certificate = sequence(signed, sha256WithEcdsa, der(0x03, Buffer.of(0), signature));
  const base64 = certificate.toString("base64").match(/.{1,64}/g).join("\n");
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    cert: `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`,
  };
}
