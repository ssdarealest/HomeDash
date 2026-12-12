import 'package:flutter_test/flutter_test.dart';
import 'package:homedash_mobile/core/hlc/hlc.dart';

void main() {
  group('HybridLogicalClock', () {
    test('pack and unpack preserve a timestamp with a compound node ID', () {
      const timestamp = HlcTimestamp(
        millis: 1735689600123,
        counter: 42,
        nodeId: 'kitchen_table:node_1',
      );

      expect(HybridLogicalClock.unpack(HybridLogicalClock.pack(timestamp)), timestamp);
    });

    test('compare orders timestamps by physical time, counter, then node ID', () {
      const earlier = HlcTimestamp(millis: 100, counter: 5, nodeId: 'node-b');
      const sameMillisLowerCounter = HlcTimestamp(millis: 100, counter: 4, nodeId: 'node-z');
      const sameTimeLowerNode = HlcTimestamp(millis: 100, counter: 5, nodeId: 'node-a');

      expect(HybridLogicalClock.compare(earlier, sameMillisLowerCounter), greaterThan(0));
      expect(HybridLogicalClock.compare(earlier, sameTimeLowerNode), greaterThan(0));
      expect(HybridLogicalClock.compare(earlier, earlier), 0);
    });
  });
}
