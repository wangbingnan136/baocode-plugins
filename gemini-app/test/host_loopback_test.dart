// Run from the sibling DioCode checkout with Flutter on macOS. Only a temporary MCP challenge is registered in this test process.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:bao_remote/acp.dart' show McpHttpServer;
import 'package:baocode/kernel/claude_code/claude_sdk_tools.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test(
    'two sessions and cancellation over the real local host bridge',
    () async {
      final tmp = Directory.systemTemp.createTempSync('nonce-lab-');
      final hosts = {
        for (final sid in ['allowed', 'denied']) sid: await McpHttpServer.open(),
      };
      const name = 'plugin:sample:nonce';
      final nonce = McpHttpServer.newToken();
      final calls = <String>[];
      var cancelled = 0;
      final active = Completer<void>();
      ClaudeSdkTools.register(
        ClaudeSdkTool(
          name: 'nonce',
          description: 'ephemeral challenge',
          inputSchema: const {'type': 'object'},
          run: (input, call) async {
            calls.add(call.sessionId!);
            if (input['wait'] == true) {
              active.complete();
              await call.cancelled!.timeout(const Duration(seconds: 5));
              cancelled++;
            }
            return nonce;
          },
        ),
      );
      final runner = pAbsolute('assets/kernel_host/runner.js');
      final plugin = pAbsolute('../baocode-plugins/gemini-app');
      final child = await Process.start(
        'bun',
        ['run', runner, '--plugin', plugin, '--entry', 'src/index.ts'],
        environment: {'TMPDIR': tmp.path, 'HOME': tmp.path},
      );
      final completed = <int, Completer<void>>{};
      final answers = <String, int>{};
      int seq = 0;
      Future<void> rpc(String method, Map<String, dynamic> p) {
        final id = ++seq;
        final done = Completer<void>();
        completed[id] = done;
        child.stdin.writeln(
          jsonEncode({
            'jsonrpc': '2.0',
            'method': method,
            'params': p,
            'id': id,
          }),
        );
        return done.future.timeout(const Duration(seconds: 10));
      }

      child.stderr.drain();
      child.stdout
          .transform(utf8.decoder)
          .transform(const LineSplitter())
          .listen((line) {
            final data = jsonDecode(line);
            if (data['id'] != null) {
              final completer = completed.remove(data['id']);
              if (data['error'] != null) {
                completer?.completeError('runtime error');
              } else {
                completer?.complete();
              }
              return;
            }
            if (data['method'] != 'session/event') return;
            final sid = data['params']['instanceId'];
            final event = data['params']['event'];
            if (event['type'] == 'interactionRequested') {
              unawaited(
                rpc('session/answer', {
                  'instanceId': sid,
                  'requestId': event['request']['id'],
                  'answer': {
                    'type': 'question',
                    'picks': [
                      [sid == 'allowed' ? '仅本次允许' : '取消'],
                    ],
                  },
                }),
              );
            }
            if (line.contains(nonce)) answers[sid] = (answers[sid] ?? 0) + 1;
            for (final host in hosts.values) {
              expect(line.contains(host.token), isFalse);
            }
          });
      try {
        await rpc('initialize', {
          'protocolVersion': 2,
          'appVersion': '1',
          'platform': 'macos',
          'arch': 'arm64',
          'locale': 'zh',
          'pluginDataDir': tmp.path,
          'dataDir': tmp.path,
          'config': {'hostTools': true},
          'secrets': {},
          'proxyEnv': {},
        });
        for (final sid in hosts.keys) {
          final end = hosts[sid]!.serve(
            Uri.encodeComponent(name),
            (m) => ClaudeSdkTools.handle(
              m,
              ClaudeSdkCall(cwd: tmp.path, sessionId: sid),
            ),
          );
          await rpc('session/create', {
            'instanceId': sid,
            'sessionId': sid,
            'settings': {},
            'cwd': tmp.path,
            'sdkServers': [],
            'mcpServers': [
              {
                'name': name,
                'type': 'http',
                'url': '${end.url}',
                'headers': end.headers,
              },
            ],
          });
        }
        Future<void> send(String sid, String text) => rpc('session/send', {
          'instanceId': sid,
          'turn': {
            'id': 't-${++seq}',
            'text': '/host-tools call $name nonce $text',
          },
        });
        await Future.wait([send('allowed', '{}'), send('denied', '{}')]);
        expect(answers.keys, orderedEquals(['allowed']));
        expect(calls, orderedEquals(['allowed']));
        final before = answers['allowed'];
        final pending = send('allowed', '{"wait":true}');
        await active.future.timeout(const Duration(seconds: 5));
        await rpc('session/cancel', {'instanceId': 'allowed'});
        await pending;
        for (int n = 0; cancelled == 0 && n < 30; n++) {
          await Future<void>.delayed(const Duration(milliseconds: 50));
        }
        expect(cancelled, 1);
        expect(answers['allowed'], before);
        expect(calls, orderedEquals(['allowed', 'allowed']));
        for (final sid in ['allowed', 'denied']) {
          await rpc('session/dispose', {'instanceId': sid});
        }
      } finally {
        child.kill();
        await child.exitCode.timeout(const Duration(seconds: 3));
        for (final host in hosts.values) {
          await host.close();
        }
        ClaudeSdkTools.unregister('nonce');
        tmp.deleteSync(recursive: true);
      }
    },
  );
}

String pAbsolute(String path) => File(path).absolute.path;
