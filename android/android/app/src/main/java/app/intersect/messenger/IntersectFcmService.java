package app.intersect.messenger;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Map;

/** Data-only pushes from the Intersect server / Matrix gateway. They never contain message text. */
public class IntersectFcmService extends FirebaseMessagingService {
    @Override
    public void onMessageReceived(RemoteMessage msg) {
        Map<String, String> d = msg.getData();
        String kind = d.get("kind");
        if (kind == null) return;
        boolean call = "call".equals(kind) || "1".equals(d.get("call"));
        if (call) { Notifier.showCall(this, "Incoming call"); return; }
        if (MainActivity.foreground) return;   // the page is open and shows the message itself
        String tag = d.get("conv") != null ? d.get("conv") : d.get("room");
        Notifier.showMessage(this, "Intersect Messenger", "New message", tag == null ? "msg" : tag);
    }

    @Override
    public void onNewToken(String token) {
        IntersectNativePlugin.tokenChanged(token);
    }
}
