package app.intersect.messenger;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.List;

@CapacitorPlugin(
    name = "IntersectNative",
    permissions = {
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS }),
        @Permission(alias = "mic", strings = { Manifest.permission.RECORD_AUDIO }),
        @Permission(alias = "camera", strings = { Manifest.permission.CAMERA })
    }
)
public class IntersectNativePlugin extends Plugin {
    private static final String MSG_CHANNEL = "messages";

    private static IntersectNativePlugin inst;
    private static String pendingLink;

    @Override
    public void load() { inst = this; }

    /** Called by MainActivity when the app is opened through intersect-messenger://sso?loginToken=... (Matrix SSO login). */
    static void deliver(String url) {
        if (inst != null) { JSObject o = new JSObject(); o.put("url", url); inst.notifyListeners("sso", o, true); }
        else pendingLink = url;
    }

    @PluginMethod
    public void pendingSso(PluginCall call) {
        JSObject o = new JSObject();
        o.put("url", pendingLink == null ? "" : pendingLink);
        pendingLink = null;
        call.resolve(o);
    }

    @PluginMethod
    public void openUrl(PluginCall call) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(call.getString("url", "")));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx().startActivity(i);
            call.resolve();
        } catch (Exception e) { call.reject(String.valueOf(e.getMessage())); }
    }

    /** Back pressed in the chat list after the app was reopened: leave the app instead of walking back through the history. */
    @PluginMethod
    public void exitApp(PluginCall call) {
        call.resolve();
        getActivity().runOnUiThread(() -> getActivity().moveTaskToBack(true));
    }

    /** Opens the system settings of the "Connection" notification so the user can hide it (the background service keeps running). */
    @PluginMethod
    public void openConnectionSettings(PluginCall call) {
        Intent i = new Intent(android.provider.Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
            .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, ctx().getPackageName())
            .putExtra(android.provider.Settings.EXTRA_CHANNEL_ID, KeepAliveService.CHANNEL)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try { ctx().startActivity(i); call.resolve(); } catch (Exception e) { call.reject(String.valueOf(e.getMessage())); }
    }

    private Context ctx() { return getContext(); }
    private AudioManager audio() { return (AudioManager) ctx().getSystemService(Context.AUDIO_SERVICE); }

    // ---------------------------------------------------------------- background connection
    @PluginMethod
    public void startService(PluginCall call) {
        try { ContextCompat.startForegroundService(ctx(), new Intent(ctx(), KeepAliveService.class)); call.resolve(); }
        catch (Exception e) { call.reject(String.valueOf(e.getMessage())); }
    }

    @PluginMethod
    public void stopService(PluginCall call) {
        ctx().stopService(new Intent(ctx(), KeepAliveService.class));
        call.resolve();
    }

    // ---------------------------------------------------------------- notifications (never contain message text)
    @PluginMethod
    public void notify(PluginCall call) {
        NotificationManager nm = (NotificationManager) ctx().getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(MSG_CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(MSG_CHANNEL, "Messages", NotificationManager.IMPORTANCE_HIGH);
            ch.enableVibration(true);
            nm.createNotificationChannel(ch);
        }
        String title = call.getString("title", "Intersect Messenger");
        String body = call.getString("body", "New message");
        String tag = call.getString("tag", "");
        Intent open = new Intent(ctx(), MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(ctx(), 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        android.app.Notification.Builder b = Build.VERSION.SDK_INT >= 26
            ? new android.app.Notification.Builder(ctx(), MSG_CHANNEL) : new android.app.Notification.Builder(ctx());
        b.setContentTitle(title).setContentText(body).setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentIntent(pi).setAutoCancel(true);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(android.app.Notification.PRIORITY_HIGH).setDefaults(android.app.Notification.DEFAULT_ALL);
        try { nm.notify(tag.hashCode(), b.build()); call.resolve(); }   // same tag = one notification per chat
        catch (SecurityException e) { call.reject("no permission"); }
    }

    @PluginMethod
    public void clearNotifications(PluginCall call) {
        ((NotificationManager) ctx().getSystemService(Context.NOTIFICATION_SERVICE)).cancelAll();
        call.resolve();
    }

    // ---------------------------------------------------------------- privacy cover (screen lock)
    @PluginMethod
    public void setPrivacy(PluginCall call) {
        MainActivity.privacy = Boolean.TRUE.equals(call.getBoolean("on", false));
        if (MainActivity.current != null) MainActivity.current.applyPrivacy();
        call.resolve();
    }

    @PluginMethod
    public void uncover(PluginCall call) {
        if (MainActivity.current != null) MainActivity.current.uncover();
        call.resolve();
    }

    // ---------------------------------------------------------------- incoming call: full-screen alert brings the app to the front
    private static final String CALL_CHANNEL = "calls";
    private static final int CALL_ID = 4242;

    @PluginMethod
    public void incomingCall(PluginCall call) {
        NotificationManager nm = (NotificationManager) ctx().getSystemService(Context.NOTIFICATION_SERVICE);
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
        String name = call.getString("name", "Someone");
        Intent open = new Intent(ctx(), MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(ctx(), 1, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        android.app.Notification.Builder b = Build.VERSION.SDK_INT >= 26
            ? new android.app.Notification.Builder(ctx(), CALL_CHANNEL) : new android.app.Notification.Builder(ctx());
        b.setContentTitle(name).setContentText("Incoming call").setSmallIcon(android.R.drawable.stat_sys_phone_call)
            .setCategory(android.app.Notification.CATEGORY_CALL).setOngoing(true).setAutoCancel(true)
            .setContentIntent(pi).setFullScreenIntent(pi, true);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(android.app.Notification.PRIORITY_MAX).setDefaults(android.app.Notification.DEFAULT_ALL);
        try { nm.notify(CALL_ID, b.build()); } catch (SecurityException ignored) {}
        // when the app is already running in the background this also tries to bring it forward directly
        try { ctx().startActivity(open); } catch (Exception ignored) {}
        call.resolve();
    }

    @PluginMethod
    public void callCancel(PluginCall call) {
        ((NotificationManager) ctx().getSystemService(Context.NOTIFICATION_SERVICE)).cancel(CALL_ID);
        call.resolve();
    }

    // ---------------------------------------------------------------- call audio routing
    private AudioDeviceInfo findDevice(String route) {
        if (Build.VERSION.SDK_INT < 31) return null;
        List<AudioDeviceInfo> list = audio().getAvailableCommunicationDevices();
        for (AudioDeviceInfo d : list) {
            int t = d.getType();
            if (route.equals("earpiece") && t == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) return d;
            if (route.equals("speaker") && t == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) return d;
            if (route.equals("bluetooth") && (t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || (Build.VERSION.SDK_INT >= 31 && t == AudioDeviceInfo.TYPE_BLE_HEADSET))) return d;
        }
        return null;
    }

    private boolean hasBluetooth() {
        AudioManager am = audio();
        if (Build.VERSION.SDK_INT >= 31) return findDevice("bluetooth") != null;
        for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) if (d.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) return true;
        return false;
    }

    @PluginMethod
    public void audioRoutes(PluginCall call) {
        JSArray routes = new JSArray();
        boolean ear = ctx().getPackageManager().hasSystemFeature("android.hardware.telephony") || Build.VERSION.SDK_INT < 31 || findDevice("earpiece") != null;
        if (ear) routes.put("earpiece");
        routes.put("speaker");
        if (hasBluetooth()) routes.put("bluetooth");
        JSObject o = new JSObject();
        o.put("routes", routes);
        call.resolve(o);
    }

    @PluginMethod
    public void callMode(PluginCall call) {
        boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        AudioManager am = audio();
        if (on) {
            am.setMode(AudioManager.MODE_IN_COMMUNICATION);
        } else {
            if (Build.VERSION.SDK_INT >= 31) am.clearCommunicationDevice();
            else { am.setSpeakerphoneOn(false); try { am.stopBluetoothSco(); } catch (Exception ignored) {} am.setBluetoothScoOn(false); }
            am.setMode(AudioManager.MODE_NORMAL);
        }
        call.resolve();
    }

    @PluginMethod
    public void setAudioRoute(PluginCall call) {
        String route = call.getString("route", "earpiece");
        AudioManager am = audio();
        if (am.getMode() != AudioManager.MODE_IN_COMMUNICATION) am.setMode(AudioManager.MODE_IN_COMMUNICATION);
        if (Build.VERSION.SDK_INT >= 31) {
            AudioDeviceInfo d = findDevice(route);
            if (d == null) { call.reject("route not available"); return; }
            am.setCommunicationDevice(d);
        } else {
            if (route.equals("bluetooth")) { am.startBluetoothSco(); am.setBluetoothScoOn(true); am.setSpeakerphoneOn(false); }
            else { try { am.stopBluetoothSco(); } catch (Exception ignored) {} am.setBluetoothScoOn(false); am.setSpeakerphoneOn(route.equals("speaker")); }
        }
        call.resolve();
    }

    // ---------------------------------------------------------------- save to gallery
    @PluginMethod
    public void saveToGallery(PluginCall call) {
        String data = call.getString("data");
        String name = call.getString("name", "intersect");
        String mime = call.getString("mime", "application/octet-stream");
        if (data == null) { call.reject("no data"); return; }
        final boolean video = mime.startsWith("video/");
        if (!video && !mime.startsWith("image/")) { call.reject("not a photo or video"); return; }
        new Thread(() -> {
            try {
                byte[] bytes = Base64.decode(data, Base64.DEFAULT);
                String safe = name.replaceAll("[^A-Za-z0-9._ -]", "_");
                if (!safe.contains(".")) safe += video ? ".mp4" : ".jpg";
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentResolver cr = ctx().getContentResolver();
                    ContentValues v = new ContentValues();
                    v.put(MediaStore.MediaColumns.DISPLAY_NAME, safe);
                    v.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                    v.put(MediaStore.MediaColumns.RELATIVE_PATH, (video ? Environment.DIRECTORY_MOVIES : Environment.DIRECTORY_PICTURES) + "/Intersect");
                    v.put(MediaStore.MediaColumns.IS_PENDING, 1);
                    Uri col = video ? MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) : MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
                    Uri u = cr.insert(col, v);
                    if (u == null) throw new Exception("insert failed");
                    try (OutputStream os = cr.openOutputStream(u)) { os.write(bytes); }
                    ContentValues done = new ContentValues();
                    done.put(MediaStore.MediaColumns.IS_PENDING, 0);
                    cr.update(u, done, null, null);
                } else {
                    File dir = new File(Environment.getExternalStoragePublicDirectory(video ? Environment.DIRECTORY_MOVIES : Environment.DIRECTORY_PICTURES), "Intersect");
                    dir.mkdirs();
                    File f = new File(dir, safe);
                    try (FileOutputStream os = new FileOutputStream(f)) { os.write(bytes); }
                    android.media.MediaScannerConnection.scanFile(ctx(), new String[] { f.getAbsolutePath() }, new String[] { mime }, null);
                }
                call.resolve();
            } catch (Exception e) { call.reject(String.valueOf(e.getMessage())); }
        }).start();
    }
}
