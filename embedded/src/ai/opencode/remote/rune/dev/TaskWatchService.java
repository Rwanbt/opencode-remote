package ai.opencode.remote.rune.dev;

import android.app.Notification;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import java.util.Set;

/**
 * Live watch while a task runs and the app is in the background: a silent "Tâche en cours"
 * (required by Android), then real alerts. Hands over to the periodic job when nothing runs.
 */
public final class TaskWatchService extends Service {
    private static final int ONGOING_ID = 1;
    static volatile boolean foreground = true;
    private Thread worker;

    private void loop(TaskWatch w) {
        Set<String> before = w.remembered();
        int failures = 0;
        while (!Thread.currentThread().isInterrupted() && !foreground) {
            try {
                before = w.check(before);
                w.remember(before);
                failures = 0;
                if (before.isEmpty()) break;
            } catch (Exception e) {
                if (++failures >= 6) break;
            }
            try { Thread.sleep(4000); } catch (InterruptedException stop) { break; }
        }
        if (!foreground) TaskWatch.schedule(this);
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override public int onStartCommand(Intent intent, int flags, int id) {
        TaskWatch w = TaskWatch.load(this);
        Notification ongoing = (w == null ? null : w.note(TaskWatch.QUIET, "Tâche en cours", "OpenCode travaille sur ton PC", null)
                .setOngoing(true).setCategory(Notification.CATEGORY_PROGRESS).build());
        if (ongoing == null) { stopSelf(); return START_NOT_STICKY; }
        if (Build.VERSION.SDK_INT >= 29) startForeground(ONGOING_ID, ongoing, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        else startForeground(ONGOING_ID, ongoing);
        if (worker == null || !worker.isAlive()) {
            worker = new Thread(() -> loop(w), "task-watch");
            worker.start();
        }
        return START_NOT_STICKY;
    }

    @Override public void onDestroy() {
        if (worker != null) worker.interrupt();
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}