package cn.nexcore.work;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.RouteInfo;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.net.Inet4Address;

/**
 * 只读本机网络信息，供「输入配对码」页预填电脑地址。
 *
 * 手机连在电脑开的热点上时，手机自己就是热点网关的另一端：默认路由的网关地址就是电脑
 * （Windows 移动热点固定 192.168.137.1）。这样用户真的只需要输入电脑上显示的 6 位配对码。
 * 拿不到网关（比如手机和电脑都连在路由器上）时返回空对象，由用户手填地址，不影响扫码流程。
 */
@CapacitorPlugin(name = "NexcoreNetwork")
public class NexcoreNetworkPlugin extends Plugin {
    @PluginMethod
    public void gateway(PluginCall call) {
        JSObject result = new JSObject();
        try {
            ConnectivityManager manager = (ConnectivityManager) getContext().getSystemService(Context.CONNECTIVITY_SERVICE);
            Network network = manager.getActiveNetwork();
            LinkProperties properties = manager.getLinkProperties(network);
            if (properties != null) {
                for (RouteInfo route : properties.getRoutes()) {
                    if (route.isDefaultRoute() && route.getGateway() instanceof Inet4Address) {
                        result.put("gateway", route.getGateway().getHostAddress());
                        break;
                    }
                }
            }
        } catch (Exception ignored) {
            // 没有活动网络或系统限制时静默返回空，交给前端手填地址。
        }
        call.resolve(result);
    }
}
