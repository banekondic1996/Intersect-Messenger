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
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaPlayer;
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

    // ---------------------------------------------------------------- 10-minute check (no foreground service)
    @PluginMethod
    public void pollStart(PluginCall call) {
        ctx().stopService(new Intent(ctx(), KeepAliveService.class));
        PollReceiver.start(ctx(), call.getString("cfg", "{}"));
        call.resolve();
    }

    @PluginMethod
    public void pollStop(PluginCall call) { PollReceiver.stop(ctx()); call.resolve(); }

    // ---------------------------------------------------------------- notifications
    @PluginMethod
    public void notify(PluginCall call) {
        Notifier.showMessage(ctx(), call.getString("title", "Intersect Messenger"), call.getString("body", "New message"), call.getString("tag", ""));
        call.resolve();
    }

    @PluginMethod
    public void clearNotifications(PluginCall call) {
        ((NotificationManager) ctx().getSystemService(Context.NOTIFICATION_SERVICE)).cancelAll();
        call.resolve();
    }

    // ---------------------------------------------------------------- Firebase (configured by the page from the server's /api/config)
    static void tokenChanged(String token) {
        if (inst != null) { JSObject o = new JSObject(); o.put("token", token); inst.notifyListeners("fcmToken", o, true); }
    }

    /** The Firebase token, or a rejection when this APK was built without google-services.json (then the app uses UnifiedPush). */
    @PluginMethod
    public void fcmToken(PluginCall call) {
        if (!Firebase.available(ctx())) { call.reject("no firebase in this build"); return; }
        try {
            com.google.firebase.messaging.FirebaseMessaging.getInstance().getToken().addOnCompleteListener(t -> {
                if (!t.isSuccessful() || t.getResult() == null) { Exception ex = t.getException(); call.reject("Google did not give this phone a token: " + (ex == null ? "unknown" : ex.getClass().getSimpleName() + " " + ex.getMessage())); return; }
                JSObject o = new JSObject(); o.put("token", t.getResult()); call.resolve(o);
            });
        } catch (Throwable e) { call.reject("Firebase failed: " + e); }
    }

    // ---------------------------------------------------------------- UnifiedPush
    static void upEndpointChanged(String endpoint) {
        if (inst != null) { JSObject o = new JSObject(); o.put("endpoint", endpoint); inst.notifyListeners("upEndpoint", o, true); }
    }

    @PluginMethod
    public void upDistributors(PluginCall call) {
        JSArray arr = new JSArray();
        for (String[] d : UnifiedPush.distributors(ctx())) { JSObject o = new JSObject(); o.put("pkg", d[0]); o.put("label", d[1]); arr.put(o); }
        JSObject r = new JSObject(); r.put("list", arr); r.put("current", UnifiedPush.distributor(ctx())); r.put("endpoint", UnifiedPush.endpoint(ctx()));
        call.resolve(r);
    }

    @PluginMethod
    public void upRegister(PluginCall call) {
        String d = call.getString("distributor", "");
        if (d.isEmpty() || !UnifiedPush.register(ctx(), d)) { call.reject("could not reach the distributor"); return; }
        JSObject r = new JSObject(); r.put("endpoint", UnifiedPush.endpoint(ctx())); call.resolve(r);   // the real endpoint arrives later as an "upEndpoint" event
    }

    @PluginMethod
    public void upUnregister(PluginCall call) { UnifiedPush.unregister(ctx()); call.resolve(); }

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
    @PluginMethod
    public void incomingCall(PluginCall call) {
        Notifier.showCall(ctx(), call.getString("name", "Someone"));
        call.resolve();
    }

    @PluginMethod
    public void callCancel(PluginCall call) {
        Notifier.cancelCall(ctx());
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

    // ---------------------------------------------------------------- voice messages through the earpiece
    // The WebView plays media with the "media" usage, which Android never sends to the earpiece. So with the
    // "earpiece" setting on, voice messages are played here with the voice-call usage in communication mode.
    private MediaPlayer vp;
    private boolean vpEnded = false;

    private void voiceRelease() {
        if (vp != null) { try { vp.stop(); } catch (Exception ignored) {} try { vp.release(); } catch (Exception ignored) {} vp = null; }
        AudioManager am = audio();
        try {
            if (Build.VERSION.SDK_INT >= 31) am.clearCommunicationDevice(); else am.setSpeakerphoneOn(false);
            am.setMode(AudioManager.MODE_NORMAL);
        } catch (Exception ignored) {}
    }

    @PluginMethod
    public void voicePlay(PluginCall call) {
        String data = call.getString("data");
        int pos = call.getInt("pos", 0);
        if (data == null) { call.reject("no data"); return; }
        try {
            voiceRelease();
            File f = new File(ctx().getCacheDir(), "voice-play.bin");
            try (FileOutputStream os = new FileOutputStream(f)) { os.write(Base64.decode(data, Base64.DEFAULT)); }
            AudioManager am = audio();
            am.setMode(AudioManager.MODE_IN_COMMUNICATION);
            if (Build.VERSION.SDK_INT >= 31) { AudioDeviceInfo d = findDevice("earpiece"); if (d != null) am.setCommunicationDevice(d); }
            else am.setSpeakerphoneOn(false);
            vpEnded = false;
            vp = new MediaPlayer();
            vp.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build());
            vp.setDataSource(f.getAbsolutePath());
            vp.setOnCompletionListener(m -> vpEnded = true);
            vp.prepare();
            if (pos > 0) vp.seekTo(pos);
            vp.start();
            call.resolve();
        } catch (Exception e) { voiceRelease(); call.reject(String.valueOf(e.getMessage())); }
    }

    @PluginMethod
    public void voiceControl(PluginCall call) {
        String op = call.getString("op", "state");
        JSObject o = new JSObject();
        try {
            if (vp != null) {
                if (op.equals("pause") && vp.isPlaying()) vp.pause();
                else if (op.equals("resume") && !vpEnded) vp.start();
                else if (op.equals("seek")) { vp.seekTo(call.getInt("pos", 0)); vpEnded = false; if (!vp.isPlaying() && call.getBoolean("play", false)) vp.start(); }
                else if (op.equals("stop")) { voiceRelease(); o.put("ended", true); call.resolve(o); return; }
                o.put("pos", vp.getCurrentPosition()); o.put("dur", vp.getDuration()); o.put("playing", vp.isPlaying()); o.put("ended", vpEnded);
                if (vpEnded) voiceRelease();
            } else { o.put("ended", true); }
        } catch (Exception e) { o.put("ended", true); }
        call.resolve(o);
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
