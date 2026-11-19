/* 定位适配层（浏览器 + Capacitor 原生 APK 共用）
 *
 * 浏览器：直接调用 navigator.geolocation（WebView/H5 的精度受浏览器限制）。
 * APK：优先调用 Capacitor Geolocation 原生插件，由 Android/iOS 系统定位服务
 *      （GPS + Wi-Fi/基站融合）给出位置和 accuracy，不需要地图厂商 key。
 *
 * 对外只暴露两个方法：
 *   adapter.native                 是否运行在原生壳里
 *   adapter.watch(onPos, onErr, opts) -> {cancel()}
 * 回调格式与浏览器 Geolocation API 一致：onPos(pos)，pos.coords.{latitude,longitude,accuracy}。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NATIVEGEO = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** 把 Capacitor 的插件错误/字符串错误统一成浏览器风格的 {code, message} */
  function normalizeError(e) {
    if (e && typeof e.code === 'number') return e;
    const msg = (e && (e.message || e.errorMessage)) || String(e || '');
    const low = msg.toLowerCase();
    if (low.includes('denied') || low.includes('permission')) {
      return { code: 1, message: msg || 'Location permission denied' };
    }
    if (low.includes('timeout') || low.includes('timed out')) {
      return { code: 3, message: msg || 'Location timeout' };
    }
    return { code: 2, message: msg || 'Location unavailable' };
  }

  function pluginOf(capacitor) {
    if (!capacitor) return null;
    let native = false;
    try {
      if (typeof capacitor.isNativePlatform === 'function') {
        native = !!capacitor.isNativePlatform();
      } else if (typeof capacitor.getPlatform === 'function') {
        native = capacitor.getPlatform() !== 'web';
      } else {
        native = capacitor.isNative === true;
      }
    } catch (_) {
      native = false;
    }
    if (!native) return null;
    return (capacitor.Plugins && capacitor.Plugins.Geolocation) || null;
  }

  function createAdapter(capacitor, nav) {
    const plugin = pluginOf(capacitor);
    const web = nav && nav.geolocation;

    function watch(onPos, onErr, opts) {
      const options = Object.assign({
        enableHighAccuracy: true,
        timeout: 15000,
        maximumAge: 0,
      }, opts || {});

      if (plugin) {
        let cancelled = false;
        let watchId = null;

        Promise.resolve()
          .then(() => (typeof plugin.requestPermissions === 'function'
            ? plugin.requestPermissions()
            : null))
          .then((perm) => {
            if (cancelled) return null;
            // Android 12+ 用户可能只给「大致位置」：coarse 授权也继续，
            // 由上层用 accuracy 分级提醒，而不是直接判定失败。
            if (perm && perm.location && perm.location !== 'granted' &&
                perm.coarseLocation !== 'granted') {
              throw { code: 1, message: 'Location permission denied' };
            }
            return plugin.watchPosition(options, (pos, err) => {
              if (cancelled) return;
              if (err) onErr(normalizeError(err));
              else if (pos && pos.coords) onPos(pos);
            });
          })
          .then((id) => {
            watchId = id;
            if (cancelled && id != null) {
              try { Promise.resolve(plugin.clearWatch({ id })).catch(() => {}); } catch (_) {}
            }
          })
          .catch((e) => {
            if (!cancelled) onErr(normalizeError(e));
          });

        return {
          native: true,
          cancel() {
            cancelled = true;
            if (watchId != null) {
              const id = watchId;
              watchId = null;
              try { Promise.resolve(plugin.clearWatch({ id })).catch(() => {}); } catch (_) {}
            }
          },
        };
      }

      if (!web || typeof web.watchPosition !== 'function') {
        // 上层会先检查 isSecureContext/geolocation，这里只做兜底
        return { native: false, cancel() {} };
      }
      const id = web.watchPosition(onPos, (e) => onErr(normalizeError(e)), options);
      return {
        native: false,
        cancel() {
          try { web.clearWatch(id); } catch (_) { /* 忽略 */ }
        },
      };
    }

    return {
      native: !!plugin,
      watch,
    };
  }

  return { createAdapter, normalizeError };
});
