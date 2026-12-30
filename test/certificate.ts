import { generateKeyPairSync, sign } from "node:crypto";

export interface Certificate {
  key: string;
  cert: string;
}

/**
 * A certificate that nobody trusts, made for one test. Node can only read
 * them, and one kept here would expire, with a key that looks like a leak.
 */
export function certificateFor(host: string): Certificate {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const algorithm = list(id("2a8648ce3d040302"));
  const name = list(der(0x31, list(id("550403"), der(0x0c, host))));
  const day = (days: number) => {
    const date = new Date(Date.now() + days * 86_400_000).toISOString();
    return der(0x18, date.replace(/\.\d+|[-:T]/g, ""));
  };
  const extension = (oid: string, value: Buffer) =>
    list(id(oid), der(0x04, value));
  const content = list(
    der(0xa0, der(0x02, Buffer.of(2))),
    der(0x02, Buffer.of(1)),
    algorithm,
    name,
    list(day(-1), day(1)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    der(
      0xa3,
      list(
        extension("551d13", list(der(0x01, Buffer.of(0xff)))),
        extension("551d11", list(der(0x82, host))),
      ),
    ),
  );
  const signature = sign("sha256", content, privateKey);
  const all = list(
    content,
    algorithm,
    der(0x03, Buffer.concat([Buffer.of(0), signature])),
  );
  const lines = all.toString("base64").match(/.{1,64}/g) ?? [];
  return {
    key: `${privateKey.export({ type: "pkcs8", format: "pem" })}`,
    cert: `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`,
  };
}

/** One value in the binary format of certificates. */
function der(tag: number, value: Buffer | string): Buffer {
  const content = Buffer.from(value as string);
  const size = content.length;
  const length =
    size < 128
      ? [size]
      : size < 256
        ? [0x81, size]
        : [0x82, size >> 8, size & 255];
  return Buffer.concat([Buffer.of(tag, ...length), content]);
}

const list = (...values: Buffer[]) => der(0x30, Buffer.concat(values));
const id = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
