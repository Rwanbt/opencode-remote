package opencode.rune.remote;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.webkit.PermissionRequest;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;

/**
 * Standalone diagnostic shell around the packaged Rune web build.
 *
 * <p>Loads the app from the private packaged origin (EmbeddedAssets.ORIGIN, intercepted locally)
 * and lets it reach https OpenCode servers on the network. It holds no server address, token or
 * password of its own: credentials are only ever entered in the page's own sign-in form. The
 * page's opt-in persistent credential is sealed through the origin-checked RuneNotify bridge
 * (sealCredential/revealCredential) under a dedicated Android Keystore AES-GCM key; the bridge
 * handles plaintext only transiently to seal or reveal it and never persists or logs it. This
 * APK is the opencode rune remote Android shell (package opencode.rune.remote) and installs
 * beside older ai.opencode.remote clients.
 */
public final class RuneDevActivity extends Activity {


    private WebView web;

    /** Dedicated Keystore alias for the page's opt-in sign-in credential (never the task-watch alias). */
    private static final String SIGNIN_KEY_ALIAS = "signin-credentials";
    private static final TaskWatchCrypto.KeyProvider SIGNIN_KEYS = new AndroidKeystoreKeyProvider(SIGNIN_KEY_ALIAS);

    /** Narrow bridge for task notifications and origin-checked credential sealing; accepted only from the packaged page. */
    private final class Notify {
        // Read on the JavaBridge thread: must never wait for the UI thread, which would stall
        // the page (and scrolling) at every call.
        private boolean packaged() {
            String current = mainFrameUrl;
            if (current == null) return false;
            Uri u = Uri.parse(current);
            return "https".equals(u.getScheme()) && EmbeddedAssets.HOST.equals(u.getHost());
        }

        @android.webkit.JavascriptInterface
        public void watch(String serverUrl, String authorization) {
            if (!packaged() || serverUrl == null || authorization == null) return;
            Uri u = Uri.parse(serverUrl);
            boolean loopback = "http".equals(u.getScheme()) && "127.0.0.1".equals(u.getHost()) && u.getPort() == 18792;
            if (!"https".equals(u.getScheme()) && !loopback) return;
            TaskWatch.configure(RuneDevActivity.this, serverUrl.replaceFirst("/+$", ""), authorization);
            runOnUiThread(() -> {
                if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[] { "android.permission.POST_NOTIFICATIONS" }, 18);
                }
            });
        }

        @android.webkit.JavascriptInterface
        @SuppressWarnings("deprecation")
        public int versionCode() {
            try { return getPackageManager().getPackageInfo(getPackageName(), 0).versionCode; } catch (Exception e) { return 0; }
        }

        @android.webkit.JavascriptInterface
        public void busy(boolean value) {
            if (packaged()) running = value;
        }

        /**
         * Seals a plaintext string into a versioned AES-GCM envelope. Origin-checked and
         * fail-closed: returns null for any non-packaged caller or any error, and never logs
         * plaintext.
         */
        @android.webkit.JavascriptInterface
        public String sealCredential(String plaintext) {
            if (!packaged() || plaintext == null) return null;
            try { return TaskWatchCrypto.seal(plaintext, SIGNIN_KEYS.key()); } catch (Exception e) { return null; }
        }

        /**
         * Opens a versioned AES-GCM envelope back to plaintext. Origin-checked and fail-closed:
         * returns null for any non-packaged caller or any error, and never logs the envelope or
         * its plaintext.
         */
        @android.webkit.JavascriptInterface
        public String revealCredential(String envelope) {
            if (!packaged() || envelope == null) return null;
            try { return TaskWatchCrypto.open(envelope, SIGNIN_KEYS.key()); } catch (Exception e) { return null; }
        }
    }

    private static final long FAST_DISPLAY_MS = 2500;
    private final Runnable relaxDisplay = () -> refreshRate(0f);
    private float requestedRate;

    /** The panel's fastest rate while a finger scrolls and through the fling, then its own choice. */
    @Override public boolean dispatchTouchEvent(android.view.MotionEvent event) {
        if (web != null) {
            web.removeCallbacks(relaxDisplay);
            int action = event.getActionMasked();
            if (action == android.view.MotionEvent.ACTION_DOWN) refreshRate(fastestRate());
            if (action == android.view.MotionEvent.ACTION_UP || action == android.view.MotionEvent.ACTION_CANCEL) {
                web.postDelayed(relaxDisplay, FAST_DISPLAY_MS);
            }
        }
        return super.dispatchTouchEvent(event);
    }

    @SuppressWarnings("deprecation")
    private float fastestRate() {
        android.view.Display display = getWindowManager().getDefaultDisplay();
        android.view.Display.Mode now = display.getMode();
        float best = now.getRefreshRate();
        for (android.view.Display.Mode mode : display.getSupportedModes()) {
            if (mode.getPhysicalWidth() == now.getPhysicalWidth() && mode.getPhysicalHeight() == now.getPhysicalHeight()) {
                best = Math.max(best, mode.getRefreshRate());
            }
        }
        return best;
    }

    private void refreshRate(float rate) {
        if (rate == requestedRate) return;
        requestedRate = rate;
        android.view.WindowManager.LayoutParams p = getWindow().getAttributes();
        p.preferredRefreshRate = rate;
        getWindow().setAttributes(p);
    }

    private volatile boolean running;
    private volatile String mainFrameUrl;

    /** Main-frame URL, reported by LocalOriginClient as each navigation starts. */
    void mainFrame(String url) {
        mainFrameUrl = url;
    }

    @Override protected void onPause() {
        super.onPause();
        TaskWatchService.foreground = false;
        TaskWatch w = TaskWatch.load(this);
        if (w == null) return;
        if (running) {
            try { startForegroundService(new Intent(this, TaskWatchService.class)); } catch (RuntimeException e) { TaskWatch.schedule(this); }
        } else {
            w.remember(new java.util.HashSet<>());
            TaskWatch.schedule(this);
        }
    }

    @Override protected void onResume() {
        super.onResume();
        styleSystemBars();
        TaskWatchService.foreground = true;
        TaskWatch.unschedule(this);
        getSystemService(android.app.NotificationManager.class).cancelAll();
    }
    private static final int CAMERA_REQUEST = 17;
    private PermissionRequest pendingCamera;

    private boolean localPage() {
        if (web == null || web.getUrl() == null) return false;
        Uri page = Uri.parse(web.getUrl());
        return "https".equals(page.getScheme()) && EmbeddedAssets.HOST.equals(page.getHost())
                && (page.getPort() == -1 || page.getPort() == 443);
    }

    private static final int FILES_REQUEST = 19;
    private Chrome chrome;

    private final class Chrome extends WebChromeClient {
        private android.webkit.ValueCallback<Uri[]> pendingFiles;

        @Override public boolean onShowFileChooser(WebView view, android.webkit.ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (!localPage()) { callback.onReceiveValue(null); return true; }
            if (pendingFiles != null) pendingFiles.onReceiveValue(null);
            pendingFiles = callback;
            Intent pick = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
                    .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
            try {
                startActivityForResult(Intent.createChooser(pick, null), FILES_REQUEST);
            } catch (RuntimeException e) {
                pendingFiles = null;
                callback.onReceiveValue(null);
            }
            return true;
        }
        @Override public void onPermissionRequest(PermissionRequest request) {
            String[] resources = request.getResources();
            String resource = resources.length == 1 ? resources[0] : "";
            String android = PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource) ? Manifest.permission.CAMERA
                    : PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource) ? Manifest.permission.RECORD_AUDIO : null;
            if (!localPage() || android == null || pendingCamera != null
                    || !EmbeddedAssets.ORIGIN.equals(request.getOrigin().toString().replaceFirst("/$", ""))) {
                request.deny();
                return;
            }
            if (checkSelfPermission(android) == PackageManager.PERMISSION_GRANTED) {
                request.grant(new String[] { resource });
                return;
            }
            pendingCamera = request;
            requestPermissions(new String[] { android }, CAMERA_REQUEST);
        }

        @Override public void onPermissionRequestCanceled(PermissionRequest request) {
            if (pendingCamera == request) pendingCamera = null;
        }
    }

    @SuppressWarnings("deprecation")
    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code != FILES_REQUEST || chrome == null || chrome.pendingFiles == null) return;
        Uri[] picked = null;
        if (result == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                picked = new Uri[data.getClipData().getItemCount()];
                for (int i = 0; i < picked.length; i++) picked[i] = data.getClipData().getItemAt(i).getUri();
            } else if (data.getData() != null) {
                picked = new Uri[] { data.getData() };
            }
        }
        chrome.pendingFiles.onReceiveValue(picked);
        chrome.pendingFiles = null;
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code != CAMERA_REQUEST || pendingCamera == null) return;
        PermissionRequest request = pendingCamera;
        pendingCamera = null;
        if (localPage() && results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED) {
            request.grant(request.getResources());
        } else {
            request.deny();
        }
    }


    /** Keeps the system bars dark to match the packaged dark Rune canvas. */
    @SuppressWarnings("deprecation")
    private void styleSystemBars() {
        Window window = getWindow();
        View decor = window.getDecorView();
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        window.setStatusBarColor(Color.BLACK);
        window.setNavigationBarColor(Color.BLACK);
        if (Build.VERSION.SDK_INT >= 29) {
            window.setStatusBarContrastEnforced(false);
            window.setNavigationBarContrastEnforced(false);
        }
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = window.getInsetsController();
            if (controller != null) {
                controller.setSystemBarsAppearance(0, WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
            }
        } else {
            decor.setSystemUiVisibility(decor.getSystemUiVisibility()
                    & ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
                    & ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        styleSystemBars();
        WebView.setWebContentsDebuggingEnabled(false);

        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(8, 8, 8));

        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setGeolocationEnabled(false);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setSaveFormData(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        // The packaged page is trusted and plays local-voice WAV frames after an explicit
        // plugin action; allow WebAudio playback even after asynchronous inference latency.
        settings.setMediaPlaybackRequiresUserGesture(false);

        TaskWatch.channels(this);
        web.addJavascriptInterface(new Notify(), "RuneNotify");
        web.setWebChromeClient((chrome = new Chrome()));
        web.setWebViewClient(new LocalOriginClient(new EmbeddedAssets(getAssets()), this));

        setContentView(web);
        styleSystemBars();
        web.loadUrl(pageUrl(this, getIntent()));
    }

    /**
     * Builds the packaged page URL. Optional intent extras:
     * --ez check true                  (?check=1 device diagnostics)
     * --es language fr                 (?language=xx, two or three lowercase letters)
     */
    static String pageUrl(android.content.Context context, Intent intent) {
        Uri.Builder builder = Uri.parse(EmbeddedAssets.ORIGIN + "/").buildUpon();
        if (intent.getBooleanExtra("check", false)) {
            builder.appendQueryParameter("check", "1");
        }
        String session = intent.getStringExtra("session");
        String server = intent.getStringExtra("server");
        TaskWatch known = context == null ? null : TaskWatch.load(context);
        // Only our own notifications open a session: the server must be the one we watch.
        if (session != null && session.matches("ses_[A-Za-z0-9]{1,64}") && known != null && known.server.equals(server)) {
            builder.appendQueryParameter("server", server).appendQueryParameter("session", session);
        }
        String language = intent.getStringExtra("language");
        if (language != null && language.matches("[a-z]{2,3}")) {
            builder.appendQueryParameter("language", language);
        }
        return builder.build().toString();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (web != null && web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (web != null) {
            web.loadUrl(pageUrl(this, intent));
        }
    }

    @Override
    protected void onDestroy() {
        pendingCamera = null;
        if (web != null) {
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
