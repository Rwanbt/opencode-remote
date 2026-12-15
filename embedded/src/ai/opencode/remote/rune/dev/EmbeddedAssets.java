package ai.opencode.remote.rune.dev;

import android.content.res.AssetManager;
import android.net.Uri;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Serves the packaged Rune web build (builds/rune-dev/web, staged into assets/rune/ by build.sh)
 * from a private https origin.
 *
 * <p>LocalOriginClient.shouldInterceptRequest routes every request for HOST here; anything else
 * returns null and is left to WebView, so the page can reach any https OpenCode server. Files are
 * streamed with the MIME type the browser needs, notably application/wasm for streaming
 * compilation.
 */
final class EmbeddedAssets {

    /** Origin the page runs on. Reserved TLD, never resolved: interception answers first. */
    static final String HOST = "tauri.localhost";
    static final String ORIGIN = "https://" + HOST;

    /** Asset folder holding the staged web build. */
    static final String ROOT = "rune";

    private static final String INDEX = "index.html";

    private static final Map<String, String> CHARSET = new HashMap<>();

    static {
        for (String text : new String[] { "html", "htm", "js", "mjs", "json", "css", "txt", "md",
                "dic", "aff", "webmanifest", "body", "svg" }) {
            CHARSET.put(text, "utf-8");
        }
    }

    private final AssetManager assets;

    EmbeddedAssets(AssetManager assets) {
        this.assets = assets;
    }

    /**
     * @return the packaged response for this URL, or null when the URL is not ours and WebView
     *         should handle it (the app's https server connections).
     */
    WebResourceResponse intercept(String rawUrl) {
        Uri uri;
        try {
            uri = Uri.parse(rawUrl);
        } catch (RuntimeException malformed) {
            return error(400, "Bad request");
        }
        if (!"https".equals(uri.getScheme()) || !HOST.equalsIgnoreCase(uri.getHost())) {
            return null;
        }
        String path;
        try {
            path = Uri.decode(uri.getEncodedPath());
        } catch (RuntimeException malformed) {
            return error(400, "Bad request");
        }
        String relative = resolve(path);
        if (relative == null) {
            return error(404, "Not found");
        }
        // The shell is packaged, so offline caching buys nothing; a registered service worker
        // would also take over fetches that WebView does not route through shouldInterceptRequest
        // on every version. Refuse the script: boot.js catches the rejected registration and the
        // page stays uncontrolled.
        if ("sw.js".equals(relative)) {
            return error(404, "Service worker disabled in the packaged shell");
        }
        InputStream stream;
        try {
            stream = assets.open(ROOT + "/" + relative, AssetManager.ACCESS_STREAMING);
        } catch (IOException missing) {
            return error(404, "Not found");
        }
        return resource(relative, stream);
    }

    /** Maps a URL path to a path inside assets/rune, or null if unsafe. */
    private static String resolve(String path) {
        if (path == null || path.isEmpty()) {
            return INDEX;
        }
        if (!path.startsWith("/")) {
            return null;
        }
        String rest = path.substring(1);
        if (rest.isEmpty() || rest.endsWith("/")) {
            rest = rest + INDEX;
        }
        if (rest.indexOf('\0') >= 0 || rest.indexOf('\\') >= 0) {
            return null;
        }
        StringBuilder clean = new StringBuilder(rest.length());
        for (String segment : rest.split("/", -1)) {
            if (segment.isEmpty() || ".".equals(segment) || "..".equals(segment)) {
                return null;
            }
            if (clean.length() > 0) {
                clean.append('/');
            }
            clean.append(segment);
        }
        return clean.length() == 0 ? INDEX : clean.toString();
    }

    private static WebResourceResponse resource(String relative, InputStream stream) {
        String extension = extensionOf(relative);
        Map<String, String> headers = new HashMap<>();
        // The build id in the page's own URLs changes with the APK; revalidate instead of caching
        // forever so reinstalling never mixes two builds.
        headers.put("Cache-Control", "no-cache");
        headers.put("X-Content-Type-Options", "nosniff");
        return new WebResourceResponse(mimeOf(extension), CHARSET.get(extension), 200, "OK", headers, stream);
    }

    private static WebResourceResponse error(int status, String message) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("X-Content-Type-Options", "nosniff");
        byte[] body = (message + "\n").getBytes(StandardCharsets.UTF_8);
        return new WebResourceResponse("text/plain", "utf-8", status,
                status == 404 ? "Not Found" : "Bad Request", headers, new ByteArrayInputStream(body));
    }

    private static String extensionOf(String path) {
        int slash = path.lastIndexOf('/');
        int dot = path.lastIndexOf('.');
        if (dot <= slash || dot == path.length() - 1) {
            return "";
        }
        return path.substring(dot + 1).toLowerCase(Locale.US);
    }

    static String mimeOf(String extension) {
        switch (extension) {
            case "html":
            case "htm":
                return "text/html";
            case "js":
            case "mjs":
                return "text/javascript";
            case "json":
                return "application/json";
            case "wasm":
                return "application/wasm";
            case "css":
                return "text/css";
            case "txt":
            case "dic":
            case "aff":
                return "text/plain";
            case "md":
                return "text/markdown";
            case "webmanifest":
                return "application/manifest+json";
            case "woff2":
                return "font/woff2";
            case "woff":
                return "font/woff";
            case "otf":
                return "font/otf";
            case "ttf":
                return "font/ttf";
            case "png":
                return "image/png";
            case "jpg":
            case "jpeg":
                return "image/jpeg";
            case "gif":
                return "image/gif";
            case "webp":
                return "image/webp";
            case "svg":
            case "body":
                return "image/svg+xml";
            case "ico":
                return "image/x-icon";
            case "wav":
                return "audio/wav";
            case "mp3":
                return "audio/mpeg";
            case "ogg":
                return "audio/ogg";
            default:
                return "application/octet-stream";
        }
    }
}
