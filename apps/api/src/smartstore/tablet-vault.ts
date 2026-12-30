import { createDecipheriv } from "node:crypto";
import { unavailable } from "./access";
import { createNaverClientSecretSign } from "./domain/naver-commerce.service";
import { denied, tabletCheckEnabled } from "./tablet-device";

type Profile = {
  storeId: string; channelNo: string; name: string; clientId: string; seller: string; secret: string;
};

export function previewEnabled() {
  return tabletCheckEnabled() && process.env.SMARTSTORE_TABLET_PREVIEW_ENABLED === "true" &&
    process.env.SMARTSTORE_WRITE_ENABLED !== "true" && process.env.SMARTSTORE_DATABASE_USER === "smartstore_reader";
}

// Independent, service-specific key. Neither the PC master key nor its
// credential table is needed by the hosted application.
function profiles(): Profile[] {
  if (!previewEnabled()) denied();
  try {
    const key = Buffer.from(process.env.SMARTSTORE_TABLET_VAULT_KEY || "", "base64");
    const data = Buffer.from(process.env.SMARTSTORE_TABLET_VAULT || "", "base64");
    if (key.length !== 32 || data.length < 29 || data.length > 8192) unavailable();
    const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    cipher.setAAD(Buffer.from("smartstore/tablet/sellers/v1"));
    cipher.setAuthTag(data.subarray(12, 28));
    const list = JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8"));
    if (!Array.isArray(list) || list.length !== 2) unavailable();
    for (const p of list) {
      if (![p.storeId, p.channelNo, p.name, p.clientId, p.seller, p.secret].every(
        v => typeof v === "string" && v.trim() && v.length <= 512) ||
          !/^[a-zA-Z0-9_-]{1,100}$/.test(p.storeId) || !/^\d{1,40}$/.test(p.channelNo)) unavailable();
    }
    if (list[0].channelNo === list[1].channelNo || list[0].storeId === list[1].storeId) unavailable();
    return list;
  } catch { return unavailable(); }
}

export function tabletTargets() {
  return profiles().map(({ name, storeId, channelNo }) => ({ name, storeId, channelNo }));
}

export function issueTabletForm(target: { storeId: string; channelNo: string }) {
  const p = profiles().find(t => t.storeId === target.storeId && t.channelNo === target.channelNo);
  if (!p) denied();
  try {
    const timestamp = String(Date.now());
    return new URLSearchParams({
      client_id: p.clientId, timestamp, grant_type: "client_credentials", type: "SELLER",
      account_id: p.seller, client_secret_sign: createNaverClientSecretSign(p.clientId, p.secret, timestamp),
    }).toString();
  } catch { return unavailable(); }
}
