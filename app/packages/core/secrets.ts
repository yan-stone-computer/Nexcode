import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { hostname, platform, userInfo } from "node:os";

/**
 * API Key 的落盘加密。
 *
 * ★ **现状（2026-10 起）**：密钥已改存到用户自己的 `<数据目录>/.env`（明文，用户可编辑），
 *   这个模块现在只服务两件事：① 把更早版本留在库里的明文升级成密文（历史补丁）；
 *   ② 读出那些老密文，供启动时一次性搬进 .env。**新的 Key 不再写到这里。**
 *
 * ★ 为什么不是「加盐慢哈希」：哈希是单向的。用慢哈希存 API Key，就再也取不回原文，
 *   也就没法把它发给模型服务——那条路只适用于**校验**口令，不适用于**使用**密钥。
 *   这里要的是「可逆，但拿到数据库文件也读不出来」，所以：
 *
 *   1. **慢哈希只用来派生加密密钥**：scrypt(N=2^15, r=8, p=1) 每次派生都要算一遍（本机约几十到一百毫秒），
 *      给「离线爆破」加上成本；盐是随机的、每次安装一份，存在库里（盐不是秘密）。
 *   2. **真正的保护来自 AES-256-GCM 认证加密**：密文被改过一个字节就解不开，
 *      不会出现「拿到一段被篡改的密钥去发请求」这种事。
 *   3. **派生材料绑定机器与用户**：平台 + 主机名 + 用户名参与派生。
 *      于是「只把数据库文件拷到别的机器」解不开（这是比固定密钥文件更实在的一层）；
 *      代价是改名/换机器后要重新填一次，代码里对此的处理是「当作没有密钥，让用户重填」，不会崩。
 *
 * 威胁模型（如实写，不吹）：
 *   - 挡得住：数据库被拷贝、被同步到网盘、被截图、被塞进备份包——里面只有密文与盐。
 *   - 挡不住：攻击者已经能在本机以你的身份运行代码（那时它能调用同样的派生逻辑）。
 *     单机应用没有更强的隔离可用，除非接操作系统密钥环；本版本不引入原生依赖，故到此为止。
 */

/** scrypt 参数写进密文里：以后调高成本时，老密文仍按它自己的参数解开。 */
const KDF = { name: "scrypt", N: 1 << 15, r: 8, p: 1, keylen: 32 } as const;

export type SealedSecret = {
  v: 1;
  kdf: { name: string; N: number; r: number; p: number; keylen: number };
  salt: string;
  iv: string;
  tag: string;
  data: string;
};

/** 每次安装一份的随机盐（base64）。放在库里，不是秘密。 */
export function newSalt() {
  return randomBytes(16).toString("base64");
}

/** 派生材料：绑定机器与用户。改名或换机器会让老密文解不开，这是有意的取舍。 */
function machineMaterial() {
  return [platform(), hostname(), userInfo().username].join("\u0000");
}

/**
 * 派生缓存：同一个盐只算一次。
 * scrypt 是故意慢的，每次读写都重算会让「保存五个端点」变成卡顿；进程内缓存既保住成本，也不影响正确性。
 */
const derived = new Map<string, Buffer>();

export function deriveMasterKey(salt: string, kdf: SealedSecret["kdf"] = KDF): Buffer {
  const cacheKey = `${salt}|${kdf.N}|${kdf.r}|${kdf.p}`;
  const cached = derived.get(cacheKey);
  if (cached) return cached;
  const key = scryptSync(machineMaterial(), Buffer.from(salt, "base64"), kdf.keylen, {
    N: kdf.N, r: kdf.r, p: kdf.p,
    // maxmem 默认 32MB，装不下 2^15×8 的工作区；128MB 足够且不至于把内存吃光。
    maxmem: 128 * 1024 * 1024
  });
  derived.set(cacheKey, key);
  return key;
}

/** 加密一条密钥。 */
export function sealSecret(plain: string, salt: string): SealedSecret {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveMasterKey(salt), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return {
    v: 1, kdf: { ...KDF }, salt,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64")
  };
}

/**
 * 解密。**解不开就抛错**，由调用方决定怎么处理（当前策略是「当作没有这把密钥」并记一条事件）：
 * 密文被篡改、盐对不上、换了机器，都会走到这里。
 */
export function openSecret(sealed: SealedSecret): string {
  if (!sealed || sealed.v !== 1 || !sealed.iv || !sealed.tag || !sealed.data || !sealed.salt) throw new Error("密文格式不受支持");
  const decipher = createDecipheriv("aes-256-gcm", deriveMasterKey(sealed.salt, sealed.kdf), Buffer.from(sealed.iv, "base64"));
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]).toString("utf8");
}

/**
 * 密钥指纹：只用于日志与排查时区分「是哪一把」，**不是安全边界**。
 * 直接往日志里写前缀等于泄露一半密钥，所以一律用这个。
 */
export function fingerprint(plain: string) {
  return createHash("sha256").update(plain).digest("hex").slice(0, 12);
}
