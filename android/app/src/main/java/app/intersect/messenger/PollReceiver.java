package app.intersect.messenger;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Fallback when neither Firebase nor UnifiedPush is available: about every 10 minutes Android wakes this receiver, which asks the servers
 * whether something new is waiting (no permanent notification, no foreground service). Messages are only counted, never read or decrypted here.
 * Android may delay the wake-up in battery saving (Doze); calls cannot ring this way.
 */
public class PollReceiver extends BroadcastReceiver {
    static final String ACTION = "app.intersect.messenger.POLL";
    private static final String PREFS = "poll";
    private static final long EVERY = 10 * 60 * 1000L;

    static void start(Context c, String cfg) {
        SharedPreferences sp = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        SharedPreferences.Editor e = sp.edit().putString("cfg", cfg);
        if (sp.getLong("since", 0) == 0) e.putLong("since", System.currentTimeMillis());
        e.apply();
        schedule(c, EVERY);
    }

    static void stop(Context c) {
        c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().apply();
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        if (am != null) am.cancel(pi(c));
    }

    private static PendingIntent pi(Context c) {
        return PendingIntent.getBroadcast(c, 7, new Intent(c, PollReceiver.class).setAction(ACTION), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static void schedule(Context c, long delay) {
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + delay, pi(c));
    }

    @Override
    public void onReceive(Context c, Intent i) {
        SharedPreferences sp = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        final String cfg = sp.getString("cfg", "");
        if (cfg.isEmpty()) return;                       // polling was switched off
        schedule(c, EVERY);                              // next round first, so a failure below never stops the cycle
        if (Intent.ACTION_BOOT_COMPLETED.equals(i.getAction()) || MainActivity.foreground) return; // the open app gets everything itself
        final PendingResult pr = goAsync();
        final Context app = c.getApplicationContext();
        new Thread(() -> {
            try { check(app, cfg); } catch (Throwable ignored) {} finally { pr.finish(); }
        }).start();
    }

    private static String get(String url, String[][] headers) throws Exception {
        HttpURLConnection h = (HttpURLConnection) new URL(url).openConnection();
        h.setConnectTimeout(7000); h.setReadTimeout(7000);
        for (String[] kv : headers) h.setRequestProperty(kv[0], kv[1]);
        if (h.getResponseCode() != 200) return null;
        StringBuilder sb = new StringBuilder();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(h.getInputStream()))) { String l; while ((l = r.readLine()) != null && sb.length() < 400000) sb.append(l); }
        return sb.toString();
    }

    private static void check(Context c, String cfgJson) throws Exception {
        SharedPreferences sp = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        JSONObject cfg = new JSONObject(cfgJson);
        String seen = sp.getString("seen", "");
        long since = sp.getLong("since", 0);
        StringBuilder add = new StringBuilder(); boolean fresh = false; String tag = "msg";
        JSONObject is = cfg.optJSONObject("is");
        if (is != null) {
            String body = get(is.getString("base") + "/api/messages", new String[][] { { "X-User", is.getString("user") }, { "X-Auth", is.getString("auth") }, { "X-Device", is.optString("dev") } });
            if (body != null) {
                JSONArray a = new JSONObject(body).optJSONArray("messages");
                for (int k = 0; a != null && k < a.length(); k++) {
                    JSONObject m = a.getJSONObject(k);
                    if (m.optBoolean("echo")) continue;
                    String id = m.optString("id");
                    if (!id.isEmpty() && !seen.contains(id)) { fresh = true; add.append(id).append(','); tag = m.optString("conv", "msg"); }
                }
            }
        }
        JSONObject mx = cfg.optJSONObject("mx");
        if (mx != null) {
            String body = get(mx.getString("hs") + "/_matrix/client/v3/notifications?limit=10", new String[][] { { "Authorization", "Bearer " + mx.getString("token") } });
            if (body != null) {
                JSONArray a = new JSONObject(body).optJSONArray("notifications");
                for (int k = 0; a != null && k < a.length(); k++) {
                    JSONObject n = a.getJSONObject(k);
                    if (n.optBoolean("read") || n.optLong("ts") < since) continue;
                    JSONObject ev = n.optJSONObject("event"); String id = ev == null ? "" : ev.optString("event_id");
                    if (!id.isEmpty() && !seen.contains(id)) { fresh = true; add.append(id).append(','); tag = "mx" + n.optString("room_id"); }
                }
            }
        }
        if (!fresh) return;
        String all = add + seen; if (all.length() > 6000) all = all.substring(0, 6000);
        sp.edit().putString("seen", all).apply();
        Notifier.showMessage(c, "Intersect Messenger", "New message", tag);
    }
}
