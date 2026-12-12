import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:tabler_icons_plus/tabler_icons_plus.dart';

import 'screens/log_screen.dart';
import 'screens/settings_screen.dart';
import 'screens/status_screen.dart';
import 'screens/test_send_sheet.dart';
import 'theme/app_theme.dart';

/// The existing Sevak Pay console, extracted from its standalone app shell.
/// It is pushed as a route from the Scraper Pay home screen.
class PayShell extends StatefulWidget {
  const PayShell({super.key});

  @override
  State<PayShell> createState() => _PayShellState();
}

class _PayShellState extends State<PayShell> {
  int _index = 0;

  void _goTo(int index) => setState(() => _index = index);

  @override
  Widget build(BuildContext context) {
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: const SystemUiOverlayStyle(
        statusBarColor: Colors.transparent,
        statusBarIconBrightness: Brightness.light,
        systemNavigationBarColor: AppColors.bgSoft,
        systemNavigationBarIconBrightness: Brightness.light,
      ),
      child: Theme(
        data: AppTheme.dark,
        child: Scaffold(
        backgroundColor: AppColors.bg,
        body: IndexedStack(
          index: _index,
          children: [
            StatusScreen(
              onOpenLog: () => _goTo(1),
              onOpenSettings: () => _goTo(2),
              onOpenTestDialog: () => showTestSendSheet(context),
            ),
            const LogScreen(),
            const SettingsScreen(),
          ],
        ),
        bottomNavigationBar: Container(
          decoration: const BoxDecoration(
            color: AppColors.bgSoft,
            border: Border(top: BorderSide(color: AppColors.border)),
          ),
          child: NavigationBar(
            selectedIndex: _index,
            onDestinationSelected: _goTo,
            destinations: const [
              NavigationDestination(
                icon: Icon(TablerIcons.accessPoint),
                selectedIcon: Icon(TablerIcons.accessPoint),
                label: 'Status',
              ),
              NavigationDestination(
                icon: Icon(TablerIcons.receipt),
                selectedIcon: Icon(TablerIcons.receipt),
                label: 'Activity',
              ),
              NavigationDestination(
                icon: Icon(TablerIcons.adjustments),
                selectedIcon: Icon(TablerIcons.adjustments),
                label: 'Settings',
              ),
            ],
          ),
        ),
      ),
      ),
    );
  }
}
