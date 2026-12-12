package app.intersect.messenger;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;

/** Shared by the page (through the plugin) and by Firebase messages that arrive while the app is closed. */
final class Notifier {
    static final String MSG_CHANNEL = "messages";
    static final String CALL_CHANNEL = "calls";
    static final int CALL_ID = 4242;

    private Notifier() {}

    private static NotificationManager nm(Context c) { return (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE); }

    private static PendingIntent open(Context c, int code) {
        Intent open = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(c, code, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    static void showMessage(Context c, String title, String body, String tag) {
        NotificationManager nm = nm(c);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(MSG_CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(MSG_CHANNEL, "Messages", NotificationManager.IMPORTANCE_HIGH);
            ch.enableVibration(true);
            nm.createNotificationChannel(ch);
        }
        android.app.Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new android.app.Notification.Builder(c, MSG_CHANNEL) : new android.app.Notification.Builder(c);
        b.setContentTitle(title).setContentText(body).setSmallIcon(android.R.drawable.stat_notify_chat).setContentIntent(open(c, 0)).setAutoCancel(true);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(android.app.Notification.PRIORITY_HIGH).setDefaults(android.app.Notification.DEFAULT_ALL);
        try { nm.notify(tag == null ? 0 : tag.hashCode(), b.build()); } catch (SecurityException ignored) {}
    }

    static void showCall(Context c, String name) {
        NotificationManager nm = nm(c);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CALL_CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CALL_CHANNEL, "Incoming calls", NotificationManager.IMPORTANCE_HIGH);
            ch.setSound(android.media.RingtoneManager.getDefaultUri(android.media.RingtoneManager.TYPE_RINGTONE),
                    new android.media.AudioAttributes.Builder()
                            .setUsage(android.media.AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                            .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build());
            ch.enableVibration(true);
            ch.setVibrationPattern(new long[] { 0, 800, 600, 800, 600, 800, 600 });
            ch.setLockscreenVisibility(android.app.Notification.VISIBILITY_PUBLIC);
            nm.createNotificationChannel(ch);
        }
        PendingIntent pi = open(c, 1);
        android.app.Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new android.app.Notification.Builder(c, CALL_CHANNEL) : new android.app.Notification.Builder(c);
        b.setContentTitle(name == null ? "Incoming call" : name).setContentText("Incoming call").setSmallIcon(android.R.drawable.stat_sys_phone_call)
            .setCategory(android.app.Notification.CATEGORY_CALL).setOngoing(true).setAutoCancel(true).setContentIntent(pi).setFullScreenIntent(pi, true);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(android.app.Notification.PRIORITY_MAX).setDefaults(android.app.Notification.DEFAULT_ALL);
        try { nm.notify(CALL_ID, b.build()); } catch (SecurityException ignored) {}
        try { c.startActivity(new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP)); } catch (Exception ignored) {}
    }

    static void cancelCall(Context c) { nm(c).cancel(CALL_ID); }
}
