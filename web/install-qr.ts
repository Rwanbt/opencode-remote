import { join } from "node:path";
const out = Bun.argv[2];
const read = (file: string) => Bun.file(join(import.meta.dir, file)).text();
const index = join(out, "index.html");
const html = await Bun.file(index).text();
const marker = '<label for="server"';
if (html.split(marker).length !== 2 || html.includes('id="scan-server"')) throw Error("Unexpected pairing form");
await Bun.write(index, html
  .replace("</style>", `${await read("qr.css")}\n</style>\n<script defer src="jsQR.js"></script>`)
  .replace(marker, `<button type="button" class="quiet" id="scan-server">Scanner un QR code</button>\n  ${marker}`));
for (const name of ["vendor/jsQR.js", "vendor/jsQR.LICENSE", "qr.js", "qr-entry.js"]) {
  await Bun.write(join(out, name.replace("vendor/", "")), await read(name));
}
const boot = join(out, "boot.js");
await Bun.write(boot, `import "./qr-entry.js";\n` + await Bun.file(boot).text());