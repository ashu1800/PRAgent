/** 固定文件槽的单文件分发包，不接受任意路径，不运行插件代码。 */
import { createHash } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { LIMITS, PLUGIN_UI_FILE } from "./index.js";
import { inspectManifestBytes, loadPluginDirectory, readRegularFileCapped } from "./manifest-core.js";

export const PACKAGE_SUFFIX = ".pragent-plugin";
const MAGIC = Buffer.from("PRAGENT-PLUGIN\x00\x01", "ascii");
const HEADER_BYTES = MAGIC.length + 12;
const DIGEST_BYTES = 64;
const MAX_PACKAGE_BYTES = HEADER_BYTES + LIMITS.manifestBytes + LIMITS.bundleBytes + LIMITS.uiBytes + DIGEST_BYTES;

/** 与宿主 store.rs 的安装摘要一致。未声明 UI 与已声明但为空的 UI 使用不同摘要域。 */
function contentDigest(files) {
  const domain = files.length === 3 ? "pragent-plugin-files-v2\0" : "pragent-plugin-files-v1\0";
  const hash = createHash("sha256").update(domain);
  const length = Buffer.alloc(8);
  for (const bytes of files) {
    length.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(length).update(bytes);
  }
  return hash.digest("hex");
}

export async function packPluginDirectory(dir, options) {
  const loaded = await loadPluginDirectory(dir, options, true);
  if (loaded.issues.length) return loaded;
  const { manifest, bundle, ui } = loaded.bytes;
  const files = ui === undefined ? [manifest, bundle] : [manifest, bundle, ui];
  const header = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(header);
  files.forEach((file, i) => header.writeUInt32BE(file.length, MAGIC.length + 4 * i));
  const digest = contentDigest(files);
  const bytes = Buffer.concat([header, ...files, Buffer.from(digest, "ascii")]);
  return { issues: [], manifest: loaded.manifest, digest, bytes };
}

export async function checkPluginPackage(file, options) {
  const fail = (message, path = "") => ({ issues: [{ path, message }] });
  let bytes;
  try {
    ({ bytes } = await readRegularFileCapped(file, MAX_PACKAGE_BYTES));
  } catch (error) {
    return fail(error.code === "ENOENT" ? "插件包不存在" : `无法读取插件包：${error.message}`);
  }
  if (bytes.length < HEADER_BYTES || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) {
    return fail("不是受支持的 v1 插件包");
  }
  const manifestLen = bytes.readUInt32BE(16);
  const bundleLen = bytes.readUInt32BE(20);
  const uiLen = bytes.readUInt32BE(24);
  if (manifestLen > LIMITS.manifestBytes || bundleLen > LIMITS.bundleBytes || uiLen > LIMITS.uiBytes) {
    return fail("插件包中的文件超出大小限制");
  }
  const bundleStart = HEADER_BYTES + manifestLen;
  const uiStart = bundleStart + bundleLen;
  const digestStart = uiStart + uiLen;
  const total = digestStart + DIGEST_BYTES;
  if (bytes.length !== total) return fail(bytes.length < total ? "插件包内容不完整" : "插件包含多余尾部");

  const manifest = bytes.subarray(HEADER_BYTES, bundleStart);
  const checked = inspectManifestBytes(manifest, options, true);
  if (checked.issues.length) return { issues: checked.issues };
  if (!checked.requiresUi && uiLen) return fail("清单未声明 UI，ui.html 长度必须为 0", PLUGIN_UI_FILE);
  const files = [manifest, bytes.subarray(bundleStart, uiStart)];
  if (checked.requiresUi) files.push(bytes.subarray(uiStart, digestStart));
  const digest = contentDigest(files);
  if (!bytes.subarray(digestStart).equals(Buffer.from(digest, "ascii"))) return fail("插件包内容摘要不匹配");
  return { issues: [], manifest: checked.manifest, digest };
}

/** 只清理本次创建、写入失败的文件，不覆盖已有的分发包。 */
export async function writePluginPackage(outPath, bytes) {
  const handle = await open(outPath, "wx");
  try {
    await handle.writeFile(bytes);
  } catch (error) {
    await handle.close();
    await rm(outPath, { force: true });
    throw error;
  }
  await handle.close();
}
