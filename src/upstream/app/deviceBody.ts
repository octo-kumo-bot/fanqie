import { randomBytes, randomInt, randomUUID } from "node:crypto";

/**
 * Builds the anonymous-device registration payload accepted by Fanqie's
 * account gateway. No user identity or login is involved; the server assigns
 * fresh device_id / install_id values in response.
 */
const ANDROID_VERSIONS = [
  { version: "9", api: 29 },
  { version: "10", api: 30 },
  { version: "11", api: 31 },
  { version: "12", api: 32 },
  { version: "13", api: 33 },
  { version: "14", api: 34 },
];

const DEVICE_MODELS = [
  "RMX1931", "MI8", "Honor10", "P30", "V1921A",
  "Redmi Note 7", "Redmi K20 Pro", "MI 9", "Mi 10 Pro",
  "SM-G9750", "Pixel 6", "HD1910", "M2011K2C",
  "LIO-AN00", "VOG-TL00", "PCLM10", "GM1900",
  "Pixel 7 Pro", "Pixel 6a", "SM-N9760", "POCO F1",
];

const DEVICE_BRANDS = [
  "realme", "Xiaomi", "Huawei", "OPPO", "vivo",
  "samsung", "OnePlus", "google", "Redmi", "HONOR", "motorola", "POCO",
];

function pick<T>(list: readonly T[]): T {
  return list[randomInt(list.length)]!;
}

function randomHex(length: number): string {
  return randomBytes(Math.ceil(length / 2)).toString("hex").slice(0, length);
}

function uniqueLocalIpv6(): string {
  const groups: string[] = [];
  for (let i = 0; i < 7; i++) {
    groups.push(randomBytes(2).toString("hex"));
  }
  return `fd${randomHex(2)}:${groups.join(":")}`;
}

export interface AppDeviceBodyResult {
  body: Record<string, unknown>;
  deviceModel: string;
}

export function generateAppDeviceBody(): AppDeviceBodyResult {
  const android = pick(ANDROID_VERSIONS);
  const deviceModel = pick(DEVICE_MODELS);
  const deviceBrand = pick(DEVICE_BRANDS);
  const now = Date.now();
  const romVersion =
    `coloros__${randomHex(4).toUpperCase()}.${String(randomInt(1_000_000)).padStart(6, "0")}.` +
    `${String(randomInt(100_000_000)).padStart(8, "0")} release-keys`;

  const header = {
    display_name: "番茄免费小说",
    aid: 1967,
    channel: "43536163a",
    package: "com.dragon.read",
    sdk_version: "3.7.0-rc.25-fanqie-xiaoshuo",
    sdk_target_version: 29,
    git_hash: "711d1a7",
    density_dpi: 240,
    display_density: "hdpi",
    resolution: "720x1280",
    language: "zh",
    timezone: 8,
    access: "wifi",
    not_request_sender: 0,
    carrier: "CHINA MOBILE",
    mcc_mnc: "46000",
    region: "CN",
    tz_name: "Asia/Shanghai",
    tz_offset: 28800,
    sim_region: "cn",
    sim_serial_number: [],
    oaid_may_support: false,
    device_platform: "android",
    custom: { host_bit: 32, dragon_device_type: 0 },
    pre_installed_channel: "",
    is_system_app: 0,
    sdk_flavor: "china",
    guest_mode: 0,
    os: "Android",
    os_version: android.version,
    os_api: android.api,
    device_model: deviceModel,
    device_brand: deviceBrand,
    device_manufacturer: deviceBrand,
    cpu_abi: "arm64-v8a",
    release_build: randomHex(7),
    cdid: randomUUID(),
    sig_hash: "a4a27c2633195374c15651ffc3c4a497",
    openudid: randomHex(20),
    clientudid: randomUUID(),
    req_id: randomUUID(),
    rom: randomHex(14).toUpperCase(),
    rom_version: romVersion,
    apk_first_install_time: now - randomInt(365) * 86_400_000,
    ipv6_list: [
      { type: "client_anpi", value: "::1" },
      { type: "client_anpi", value: uniqueLocalIpv6() },
      { type: "client_anpi", value: uniqueLocalIpv6() },
    ],
  };
  return {
    body: { magic_tag: "ss_app_log", header, _gen_time: now },
    deviceModel,
  };
}
