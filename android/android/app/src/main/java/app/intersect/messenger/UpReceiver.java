package app.intersect.messenger;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import org.json.JSONObject;

/** Answers from the user's UnifiedPush distributor: new endpoint, wake-up message, registration failed / removed. */
public class UpReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) {
        String a = i.getAction(); if (a == null) return;
        String token = i.getStringExtra("token");
        if (token == null || !token.equals(UnifiedPush.token(c))) return;   // not ours
        switch (a) {
            case "org.unifiedpush.android.connector.NEW_ENDPOINT": {
                String e = i.getStringExtra("endpoint");
                if (e != null && !e.isEmpty()) { UnifiedPush.setEndpoint(c, e); IntersectNativePlugin.upEndpointChanged(e); }
                break;
            }
            case "org.unifiedpush.android.connector.MESSAGE": {
                byte[] b = i.getByteArrayExtra("bytesMessage");
                String s = b != null ? new String(b, java.nio.charset.StandardCharsets.UTF_8) : i.getStringExtra("message");
                onWake(c, s == null ? "" : s);
                break;
            }
            case "org.unifiedpush.android.connector.UNREGISTERED":
            case "org.unifiedpush.android.connector.REGISTRATION_FAILED":
                UnifiedPush.setEndpoint(c, "");
                IntersectNativePlugin.upEndpointChanged("");
                break;
            default: break;
        }
    }

    /** Intersect server: {"kind":"msg|call","conv":..}. Matrix push (event_id_only): {"notification":{"type":..,"room_id":..}} or our gateway's {"kind":"mx",...}. Never any message text. */
    private static void onWake(Context c, String body) {
        boolean call = false; String tag = "msg";
        try {
            JSONObject o = new JSONObject(body);
            String kind = o.optString("kind", "");
            JSONObject n = o.optJSONObject("notification");
            if (n != null) { call = "m.call.invite".equals(n.optString("type")); tag = "mx" + n.optString("room_id", ""); }
            else { call = "call".equals(kind) || "1".equals(o.optString("call")); String t = o.optString("conv", o.optString("room", "")); if (!t.isEmpty()) tag = t; }
        } catch (Exception ignored) {}
        if (call) { Notifier.showCall(c, "Incoming call"); return; }
        if (MainActivity.foreground) return;
        Notifier.showMessage(c, "Intersect Messenger", "New message", tag);
    }
}
