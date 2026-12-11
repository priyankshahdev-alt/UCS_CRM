import 'dart:ui' as ui;

/// Registers Flutter plugins in the WorkManager background isolate. Mobile
/// only; the web build uses the no-op stub instead.
void ensurePluginRegistrant() {
  ui.DartPluginRegistrant.ensureInitialized();
}
