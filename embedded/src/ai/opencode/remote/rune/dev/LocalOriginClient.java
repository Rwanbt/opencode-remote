package ai.opencode.remote.rune.dev;

import android.net.Uri;
import android.util.Log;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.util.Locale;

/**
 * Intercepts the packaged origin locally and keeps everything else on https.
 *
 * <p>There is no JavaScript bridge: nothing is exposed to the page, no script is injected, and
 * file/content URLs are neither loaded nor reachable.
 */
final class LocalOriginClient extends WebViewClient {

    private static final String TAG = "RuneDev";

    private final EmbeddedAssets assets;
    private final RuneDevActivity host;

    LocalOriginClient(EmbeddedAssets assets, RuneDevActivity host) {
        this.assets = assets;
        this.host = host;
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        return assets.intercept(request.getUrl().toString());
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        Uri url = request.getUrl();
        String scheme = url.getScheme() == null ? "" : url.getScheme().toLowerCase(Locale.US);
        boolean packaged = "https".equals(scheme) && EmbeddedAssets.HOST.equalsIgnoreCase(url.getHost());
        if (packaged) return false;
        // Only the packaged app ever runs in the main frame: other pages open in the browser, so
        // no foreign page shares the app's origin bridge (RuneNotify) or storage.
        if (request.isForMainFrame() && "https".equals(scheme)) {
            try {
                host.startActivity(new android.content.Intent(android.content.Intent.ACTION_VIEW, url)
                        .addCategory(android.content.Intent.CATEGORY_BROWSABLE));
            } catch (RuntimeException ignored) { }
            return true;
        }
        return !request.isForMainFrame() && "https".equals(scheme) ? false : true;
    }

    @Override
    public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
        host.mainFrame(url);
    }

    @Override
    public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
        if (request.isForMainFrame()) {
            Log.e(TAG, "main frame error " + error.getErrorCode());
        }
    }

    @Override
    public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        Log.e(TAG, "WebView renderer gone, crash=" + detail.didCrash());
        host.finish();
        return true;
    }
}
