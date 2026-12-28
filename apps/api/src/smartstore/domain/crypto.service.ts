import { Injectable } from "@nestjs/common";
import { createDecipheriv, createHash } from "crypto";

@Injectable()
export class CryptoService {
  constructor(private readonly masterKey?: string) {}

  decrypt(payload: string): string {
    if (!this.masterKey?.trim() || this.masterKey === "development-master-key") {
      throw new Error("SMARTSTORE_MASTER_KEY_REQUIRED");
    }
    const key = createHash("sha256").update(this.masterKey).digest();
    const [ivBase64, tagBase64, dataBase64] = payload.split(":");
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivBase64, "base64"));
    decipher.setAuthTag(Buffer.from(tagBase64, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(dataBase64, "base64")),
      decipher.final(),
    ]).toString("utf8");
  }
}
