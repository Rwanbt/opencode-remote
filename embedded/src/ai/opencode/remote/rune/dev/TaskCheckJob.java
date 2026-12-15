package ai.opencode.remote.rune.dev;

import android.app.job.JobParameters;
import android.app.job.JobService;

/** Every 15 minutes while the app is closed: tasks started or finished on the PC meanwhile. */
public final class TaskCheckJob extends JobService {
    private Thread worker;

    @Override public boolean onStartJob(JobParameters params) {
        TaskWatch w = TaskWatch.load(this);
        if (w == null || TaskWatchService.foreground) return false;
        worker = new Thread(() -> {
            try {
                w.remember(w.check(w.remembered()));
            } catch (Exception ignored) { }
            jobFinished(params, false);
        }, "task-check");
        worker.start();
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) {
        if (worker != null) worker.interrupt();
        return true;
    }
}