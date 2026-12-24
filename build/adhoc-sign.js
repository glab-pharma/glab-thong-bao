// Mac chưa có chứng chỉ Apple: ký "ad-hoc" để máy Mac chip Apple không báo "app bị hỏng".
// Người dùng vẫn phải mở lần đầu qua Cài đặt hệ thống → Quyền riêng tư & Bảo mật → "Vẫn mở".
const { execSync } = require("child_process");
const path = require("path");
exports.default = async function (ctx) {
  if (ctx.electronPlatformName !== "darwin") return;
  const app = path.join(ctx.appOutDir, ctx.packager.appInfo.productFilename + ".app");
  execSync(`codesign --force --deep --sign - "${app}"`, { stdio: "inherit" });
};
