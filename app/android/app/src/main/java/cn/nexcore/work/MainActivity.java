package cn.nexcore.work;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NexcoreClipboardPlugin.class);
        registerPlugin(NexcoreNotificationsPlugin.class);
        registerPlugin(NexcoreNetworkPlugin.class);
        super.onCreate(savedInstanceState);
        // 扫码配对要开相机。先拿到运行时权限，WebView 里的 getUserMedia 才不会一直卡在授权上
        // （部分机型上表现为「摄像头半天不打开」）。
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] { Manifest.permission.CAMERA }, 2108);
        }
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, 2107);
        }
    }
}
