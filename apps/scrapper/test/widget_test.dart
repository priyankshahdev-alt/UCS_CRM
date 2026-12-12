import 'package:flutter_test/flutter_test.dart';
import 'package:scrapper/api_config.dart';

void main() {
  test('scraper defaults are configured', () {
    expect(kScraperKey, isNotEmpty);
    expect(kBackendUrl, isNotEmpty);
    expect(kBackendOptions, isNotEmpty);
  });
}
