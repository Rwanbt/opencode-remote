package ai.opencode.remote.probe;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;
import android.webkit.*;

public class Probe extends Activity {
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        WebView view = new WebView(this);
        setContentView(view);
        view.getSettings().setJavaScriptEnabled(true);
        view.getSettings().setAllowFileAccess(false);
        view.getSettings().setDomStorageEnabled(true);
        if (getIntent().getBooleanExtra("rune", false)) {
            view.setWebViewClient(new WebViewClient());
            String fixture = getIntent().getBooleanExtra("fixture", false) ? "server=http://127.0.0.1:8791" : "";
            String check = getIntent().getBooleanExtra("check", true) ? "check=1&" : "";
            view.loadUrl("http://127.0.0.1:8790/?" + check + fixture);
            return;
        }
        view.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onConsoleMessage(ConsoleMessage line) {
                Log.i("RuneProbe", line.message());
                return true;
            }
        });
        try (java.io.InputStream source = getAssets().open("probe.html")) {
            java.util.Scanner reader = new java.util.Scanner(source, "UTF-8").useDelimiter("\\A");
            view.loadDataWithBaseURL("https://tauri.localhost/", reader.next(), "text/html", "UTF-8", null);
        } catch (java.io.IOException error) {
            throw new IllegalStateException(error);
        }
    }
}
