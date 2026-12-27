package cn.nexcore.work;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

import androidx.core.app.NotificationCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "NexcoreNotifications")
public class NexcoreNotificationsPlugin extends Plugin {
    private static final String CHANNEL_ID = "nexcore_tasks";

    @PluginMethod
    public void notify(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33
                && getContext().checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            call.reject("请先允许 NexcoreWork 发送通知");
            return;
        }

        String title = call.getString("title", "NexcoreWork");
        String body = call.getString("body", "任务已结束");
        String sessionId = call.getString("sessionId", "");

        Intent intent = new Intent(getContext(), MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        intent.putExtra("sessionId", sessionId);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pending = PendingIntent.getActivity(
                getContext(), (int) (System.currentTimeMillis() & 0x7fffffff), intent, flags);

        NotificationManager manager = (NotificationManager) getContext().getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, "任务完成", NotificationManager.IMPORTANCE_DEFAULT);
            channel.setDescription("任务完成、失败或停止时提醒");
            manager.createNotificationChannel(channel);
        }

        Notification notification = new NotificationCompat.Builder(getContext(), CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setContentIntent(pending)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .build();
        manager.notify((int) (System.currentTimeMillis() & 0x7fffffff), notification);
        call.resolve(new JSObject());
    }
}
