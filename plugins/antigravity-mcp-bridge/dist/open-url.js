import { spawn } from "node:child_process";
/** Open a URL in the default browser. No shell, and no stdio: stdout belongs to MCP. */
export function openInBrowser(url, platform = process.platform) {
    const [command, args] = platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : [platform === "darwin" ? "open" : "xdg-open", [url]];
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", (error) => console.error(`[antigravity-mcp-bridge] could not open the browser: ${error.message}`));
    child.unref();
}
//# sourceMappingURL=open-url.js.map