declare module "noise-handshake" {
  export default class Noise {
    constructor(pattern: string, initiator: boolean, staticKeypair?: { publicKey: Uint8Array; secretKey: Uint8Array }, options?: { psk?: Uint8Array });
    initialise(prologue: Uint8Array, remoteStatic?: Uint8Array): void;
    send(payload?: Uint8Array): Uint8Array;
    recv(message: Uint8Array): Uint8Array;
    complete: boolean;
    s: { publicKey: Uint8Array; secretKey: Uint8Array };
    tx: Uint8Array;
    rx: Uint8Array;
    rs?: Uint8Array;
  }
}

declare module "noise-handshake/cipher.js" {
  export default class Cipher {
    constructor(key: Uint8Array);
    encrypt(plaintext: Uint8Array, additionalData?: Uint8Array): Uint8Array;
    decrypt(ciphertext: Uint8Array, additionalData?: Uint8Array): Uint8Array;
  }
}

declare module "sodium-javascript/crypto_hash_sha256.js" {
  export function crypto_hash_sha256(out: Uint8Array, message: Uint8Array, length: number): number;
}
