import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'api_config.dart';
import 'channel.dart';
import 'pay/state/app_state.dart';
import 'scraper_page.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await ApiConfig.load();
  await initChannel();
  SystemChrome.setSystemUIOverlayStyle(
    const SystemUiOverlayStyle(
      statusBarColor: Colors.transparent,
      statusBarIconBrightness: Brightness.dark,
      systemNavigationBarColor: Color(0xFFF7F7F8),
      systemNavigationBarIconBrightness: Brightness.dark,
    ),
  );

  final payState = AppState();
  runApp(ScraperPayApp(payState: payState));
  // Keep the SMS observer alive even while the scraper screen is on top.
  payState.start();
}

class ScraperPayApp extends StatelessWidget {
  const ScraperPayApp({super.key, required this.payState});

  final AppState payState;

  @override
  Widget build(BuildContext context) {
    return AppScope(
      state: payState,
      child: MaterialApp(
        title: 'Scraper Pay',
        debugShowCheckedModeBanner: false,
        theme: ThemeData(
          colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xFF1565C0)),
          useMaterial3: true,
        ),
        home: const HomeShell(),
      ),
    );
  }
}

class HomeShell extends StatelessWidget {
  const HomeShell({super.key});

  @override
  Widget build(BuildContext context) {
    return const AnnotatedRegion<SystemUiOverlayStyle>(
      value: SystemUiOverlayStyle(
        statusBarColor: Colors.transparent,
        statusBarIconBrightness: Brightness.dark,
        systemNavigationBarColor: Color(0xFFF7F7F8),
        systemNavigationBarIconBrightness: Brightness.dark,
      ),
      child: ScraperPage(),
    );
  }
}
