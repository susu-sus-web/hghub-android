import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const androidDir = join(root, "src-tauri", "gen", "android");

if (!existsSync(androidDir)) {
  process.exit(0);
}

function findFile(dir, targetName) {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      const found = findFile(full, targetName);
      if (found) return found;
    } else if (entry === targetName) {
      return full;
    }
  }
  return null;
}

const javaRoot = join(androidDir, "app", "src", "main", "java");
const mainActivityPath = findFile(javaRoot, "MainActivity.kt");

if (mainActivityPath) {
  const original = readFileSync(mainActivityPath, "utf8");
  const pkgMatch = /^package\s+([^\r\n]+)/m.exec(original);
  const pkg = pkgMatch ? pkgMatch[1].trim() : "com.hghub.huangguo";
  const hasEdgeToEdge = original.includes("enableEdgeToEdge");

  const imports = [
    "import android.app.Activity",
    "import android.content.Intent",
    "import android.content.pm.ActivityInfo",
    "import android.os.Build",
    "import android.os.Bundle",
    "import android.view.View",
    "import android.view.WindowInsets",
    "import android.view.WindowInsetsController",
    "import android.view.WindowManager",
    "import android.widget.Toast",
  ];
  if (hasEdgeToEdge) {
    imports.push("import androidx.activity.enableEdgeToEdge");
  }

  const edgeCall = hasEdgeToEdge ? "    enableEdgeToEdge()\n" : "";

  const kotlinSource = `package ${pkg}

${imports.join("\n")}

class MainActivity : TauriActivity() {
  private var pendingExportPath: String? = null

  override fun onCreate(savedInstanceState: Bundle?) {
${edgeCall}    super.onCreate(savedInstanceState)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      window.attributes = window.attributes.apply {
        layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    }
  }

  fun applyOrientation(landscape: Boolean) {
    runOnUiThread {
      if (landscape) {
        hideSystemBars()
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
      } else {
        showSystemBars()
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        window.decorView.postDelayed({
          if (requestedOrientation == ActivityInfo.SCREEN_ORIENTATION_PORTRAIT) {
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
          }
        }, 1500)
      }
    }
  }

  fun saveFileToCloud(filePath: String, fileName: String, mimeType: String) {
    runOnUiThread {
      pendingExportPath?.let { old ->
        if (old != filePath) {
          try { java.io.File(old).delete() } catch (_: Throwable) {}
        }
      }
      pendingExportPath = filePath
      try {
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
          addCategory(Intent.CATEGORY_OPENABLE)
          type = mimeType
          putExtra(Intent.EXTRA_TITLE, fileName)
        }
        @Suppress("DEPRECATION")
        startActivityForResult(intent, 9401)
      } catch (e: Throwable) {
        Toast.makeText(this, "无法拉起系统保存面板: \${e.message}", Toast.LENGTH_LONG).show()
      }
    }
  }

  @Suppress("DEPRECATION")
  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    super.onActivityResult(requestCode, resultCode, data)
    if (requestCode != 9401) return
    val srcPath = pendingExportPath
    pendingExportPath = null
    if (srcPath == null) return
    val srcFile = java.io.File(srcPath)
    val targetUri = data?.data
    if (resultCode != Activity.RESULT_OK || targetUri == null) {
      try { srcFile.delete() } catch (_: Throwable) {}
      return
    }
    Toast.makeText(this, "正在上传写入 Google Drive...", Toast.LENGTH_SHORT).show()
    val appCtx = applicationContext
    Thread {
      var ok = false
      try {
        appCtx.contentResolver.openOutputStream(targetUri)?.use { out ->
          srcFile.inputStream().use { input ->
            input.copyTo(out, 64 * 1024)
          }
          out.flush()
          ok = true
        }
      } catch (_: Throwable) {
        ok = false
      } finally {
        try { srcFile.delete() } catch (_: Throwable) {}
      }
      runOnUiThread {
        val msg = if (ok) "已成功保存到 Google Drive / 指定位置" else "保存失败，请重试"
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
      }
    }.start()
  }

  private fun hideSystemBars() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      window.insetsController?.let { controller ->
        controller.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsets.Type.systemBars())
      }
    } else {
      @Suppress("DEPRECATION")
      window.decorView.systemUiVisibility = (
        View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
          or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
          or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
          or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
          or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
          or View.SYSTEM_UI_FLAG_FULLSCREEN
      )
    }
  }

  private fun showSystemBars() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      window.insetsController?.show(WindowInsets.Type.systemBars())
    } else {
      @Suppress("DEPRECATION")
      window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_VISIBLE
    }
  }
}
`;
  writeFileSync(mainActivityPath, kotlinSource, "utf8");
  console.log(`[android] patched ${mainActivityPath}`);
}

const manifestPath = join(androidDir, "app", "src", "main", "AndroidManifest.xml");
if (existsSync(manifestPath)) {
  let manifest = readFileSync(manifestPath, "utf8");
  if (manifest.includes('android:usesCleartextTraffic="${usesCleartextTraffic}"')) {
    manifest = manifest.replace(
      'android:usesCleartextTraffic="${usesCleartextTraffic}"',
      'android:usesCleartextTraffic="true"',
    );
  } else if (!manifest.includes("android:usesCleartextTraffic=")) {
    manifest = manifest.replace("<application", '<application android:usesCleartextTraffic="true"');
  }
  writeFileSync(manifestPath, manifest, "utf8");
  console.log(`[android] patched ${manifestPath}`);
}

const proguardPath = join(androidDir, "app", "proguard-rules.pro");
if (existsSync(proguardPath)) {
  const rule = "-keep class * extends androidx.appcompat.app.AppCompatActivity { public void applyOrientation(boolean); public void saveFileToCloud(java.lang.String, java.lang.String, java.lang.String); }";
  const current = readFileSync(proguardPath, "utf8");
  if (!current.includes("saveFileToCloud")) {
    writeFileSync(proguardPath, `${current.trimEnd()}\n${rule}\n`, "utf8");
    console.log(`[android] patched ${proguardPath}`);
  }
}
