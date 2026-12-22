import fs from "node:fs";

// 英文 MSI 的代码页 1252 无法直接保存中文。RTF 用有符号的 UTF-16 码元表示 Unicode。
const text = fs.readFileSync("LICENSE", "utf8")
  .replace(/[\\{}]/g, "\\$&")
  // Tauri 会把真实换行再次转为段落，文件本身必须保持单行。
  .replace(/\r\n?|\n/g, "\\par ")
  .replace(/[^\x00-\x7f]/g, char => {
    const unit = char.charCodeAt(0);
    return `\\u${unit > 32767 ? unit - 65536 : unit}?`;
  });

const rtf = String.raw`{\rtf1\ansi\deff0\uc1{\fonttbl{\f0\fnil Microsoft YaHei;}}\f0\fs18 ${text}}`;
fs.mkdirSync("src-tauri/target", { recursive: true });
fs.writeFileSync("src-tauri/target/windows-license.rtf", rtf);
