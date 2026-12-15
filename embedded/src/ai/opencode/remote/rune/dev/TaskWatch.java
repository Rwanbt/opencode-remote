package ai.opencode.remote.rune.dev;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.GeneralSecurityException;
import java.security.Key;
import java.security.KeyStore;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Set;

import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

/** Shared task watching for the foreground service (live) and the periodic job (app closed). */
final class TaskWatch {
    static final String QUIET = "tasks-running";
    static final String ALERT = "tasks-alerts";
    static final int JOB = 1223;
    private static final String PREFS = "task-watch";
    private static final String KEY_ALIAS = "task-watch-credentials";
    private static final TaskWatchCrypto.KeyProvider KEYS = new AndroidKeystoreKeyProvider();

    /** Key material is generated and used inside AndroidKeyStore only; never persisted by us. */
    private static final class AndroidKeystoreKeyProvider implements TaskWatchCrypto.KeyProvider {
        @Override public synchronized SecretKey key() throws Exception {
            KeyStore store = KeyStore.getInstance("AndroidKeyStore");
            store.load(null);
            if (store.containsAlias(KEY_ALIAS)) {
                Key key = store.getKey(KEY_ALIAS, null);
                if (key instanceof SecretKey) return (SecretKey) key;
                throw new GeneralSecurityException("unexpected task-watch key type");
            }
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .setRandomizedEncryptionRequired(true)
                    .build());
            return generator.generateKey();
        }
    }

    private static final class SharedPrefs implements TaskWatchVault.Prefs {
        private final SharedPreferences prefs;

        SharedPrefs(SharedPreferences prefs) {
            this.prefs = prefs;
        }

        @Override public String get(String key) {
            return prefs.getString(key, null);
        }

        @Override public void update(String putKey, String putValue, String... removeKeys) {
            SharedPreferences.Editor editor = prefs.edit().putString(putKey, putValue);
            for (String key : removeKeys) editor.remove(key);
            editor.commit();
        }

        @Override public void remove(String... keys) {
            SharedPreferences.Editor editor = prefs.edit();
            for (String key : keys) editor.remove(key);
            editor.commit();
        }
    }

    private static TaskWatchVault.Prefs store(Context c) {
        return new SharedPrefs(c.getSharedPreferences(PREFS, Context.MODE_PRIVATE));
    }

    final Context context;
    final String server;
    final String auth;
    private final SharedPreferences prefs;

    private TaskWatch(Context c, String server, String auth) {
        this.context = c;
        this.server = server;
        this.auth = auth;
        this.prefs = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static TaskWatch load(Context c) {
        TaskWatchVault.Credentials saved = TaskWatchVault.load(store(c), KEYS);
        return saved == null ? null : new TaskWatch(c, saved.server, saved.auth);
    }

    static void configure(Context c, String server, String auth) {
        TaskWatchVault.save(store(c), KEYS, server, auth);
    }

    static void channels(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        NotificationChannel quiet = new NotificationChannel(QUIET, "Tâches en cours", NotificationManager.IMPORTANCE_MIN);
        quiet.setShowBadge(false);
        quiet.setSound(null, null);
        quiet.enableVibration(false);
        nm.createNotificationChannel(quiet);
        nm.createNotificationChannel(new NotificationChannel(ALERT, "Tâches terminées et actions requises", NotificationManager.IMPORTANCE_HIGH));
    }

    static void schedule(Context c) {
        JobInfo job = new JobInfo.Builder(JOB, new ComponentName(c, TaskCheckJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(15 * 60 * 1000L)
                .build();
        try {
            c.getSystemService(JobScheduler.class).schedule(job);
        } catch (RuntimeException e) {
            // Called from onPause: a refused background check must never take the app down.
            android.util.Log.w("TaskWatch", "periodic check not scheduled", e);
        }
    }

    static void unschedule(Context c) {
        c.getSystemService(JobScheduler.class).cancel(JOB);
    }

    JSONObject get(String path) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(server + path).openConnection();
        c.setConnectTimeout(8000);
        c.setReadTimeout(8000);
        c.setInstanceFollowRedirects(false);
        c.setRequestProperty("Authorization", auth);
        c.setRequestProperty("Accept", "application/json");
        try {
            if (c.getResponseCode() != 200) throw new IllegalStateException("HTTP " + c.getResponseCode());
            InputStream in = c.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            for (int n; (n = in.read(buf)) > 0 && out.size() < (4 << 20); ) out.write(buf, 0, n);
            return new JSONObject(out.toString("UTF-8"));
        } finally {
            c.disconnect();
        }
    }

    private JSONObject session(String id) {
        try {
            JSONObject s = get("/api/session/" + id);
            JSONObject d = s.optJSONObject("data");
            return d != null ? d : s;
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    /** Root sessions currently running (sub-agent sessions are followed through their root). */
    Set<String> running() throws Exception {
        JSONObject data = get("/api/session/active").optJSONObject("data");
        Set<String> ids = new HashSet<>();
        if (data == null) return ids;
        for (Iterator<String> it = data.keys(); it.hasNext(); ) {
            String id = it.next();
            if (!id.matches("ses_[A-Za-z0-9_-]{1,64}")) continue;
            if (session(id).optString("parentID", "").isEmpty()) ids.add(id);
        }
        return ids;
    }

    String title(String id) {
        String t = session(id).optString("title", "");
        return t.isEmpty() ? "Session OpenCode" : t;
    }

    /** "Tâche terminée", "Tâche interrompue" or "Erreur", from the session's last idle outcome. */
    String outcome(String id) {
        try {
            JSONArray m = get("/api/session/" + id + "/message?limit=8").optJSONArray("data");
            for (int i = 0; m != null && i < m.length(); i++) {
                JSONObject e = m.getJSONObject(i);
                if (!"idle".equals(e.optString("type"))) continue;
                String o = e.optString("outcome");
                if ("succeeded".equals(o)) return "Tâche terminée";
                if (o.contains("interrupt") || o.contains("cancel")) return "Tâche interrompue";
                return "Erreur";
            }
        } catch (Exception ignored) { }
        return "Tâche terminée";
    }

    Notification.Builder note(String channel, String title, String text, String sessionID) {
        Intent i = new Intent(context, RuneDevActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (sessionID != null) i.putExtra("session", sessionID).putExtra("server", server);
        PendingIntent open = PendingIntent.getActivity(context, sessionID == null ? 0 : sessionID.hashCode(), i,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new Notification.Builder(context, channel)
                .setSmallIcon(context.getResources().getIdentifier("ic_notify", "drawable", context.getPackageName()))
                .setContentTitle(title)
                .setContentText(text)
                .setContentIntent(open)
                .setColor(0xFFFB8A5A);
    }

    void alert(String key, String title, String text, String sessionID) {
        Set<String> seen = new HashSet<>(prefs.getStringSet("alerted", new HashSet<>()));
        if (!seen.add(key)) return;
        if (seen.size() > 300) seen.clear();
        prefs.edit().putStringSet("alerted", seen).apply();
        context.getSystemService(NotificationManager.class)
                .notify(key.hashCode(), note(ALERT, title, text, sessionID).setAutoCancel(true).build());
    }

    /** One check: alerts for finished roots since `before`, and for waiting permissions/questions. */
    Set<String> check(Set<String> before) throws Exception {
        Set<String> now = running();
        for (String id : before) {
            if (!now.contains(id)) alert("done:" + id + ":" + System.currentTimeMillis() / 60000, outcome(id), title(id), id);
        }
        JSONArray perms = get("/api/permission/request").optJSONArray("data");
        for (int i = 0; perms != null && i < perms.length(); i++) {
            JSONObject p = perms.getJSONObject(i);
            String sid = p.optString("sessionID", null);
            alert("perm:" + p.optString("id"), "Action requise", "Permission demandée · " + (sid == null ? "OpenCode" : title(sid)), sid);
        }
        for (String id : now) {
            try {
                JSONArray forms = get("/api/session/" + id + "/form").optJSONArray("data");
                for (int i = 0; forms != null && i < forms.length(); i++) {
                    alert("form:" + forms.getJSONObject(i).optString("id"), "Action requise", "Question de l’agent · " + title(id), id);
                }
            } catch (Exception ignored) { }
        }
        return now;
    }

    Set<String> remembered() {
        return new HashSet<>(prefs.getStringSet("running", new HashSet<>()));
    }

    void remember(Set<String> running) {
        prefs.edit().putStringSet("running", running).apply();
    }
}