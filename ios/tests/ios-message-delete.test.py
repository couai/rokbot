#!/usr/bin/env python3
"""Unit tests for iOS chat message long-press single & multi-select delete."""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
IOS_DIR = ROOT / 'ios' / 'clients' / 'ios'


class TestIOSMessageDelete(unittest.TestCase):
    def test_pure_foundation_helpers_on_macos(self):
        if sys.platform != 'darwin' or not shutil.which('clang'):
            self.skipTest('macOS clang is required')
        with tempfile.TemporaryDirectory() as tmp:
            driver = Path(tmp) / 'test_driver.m'
            bin_path = Path(tmp) / 'test_driver'
            driver.write_text(r'''
#import <Foundation/Foundation.h>
#import <assert.h>
#import "RBMessageDelete.h"

int main(void) {
  @autoreleasepool {
    assert([RBMessageDeleteSafeStr(nil) isEqualToString:@""]);
    assert([RBMessageDeleteSafeStr(NSNull.null) isEqualToString:@""]);
    assert([RBMessageDeleteSafeStr(@"null") isEqualToString:@""]);
    assert([RBMessageDeleteSafeStr(@"  hello  ") isEqualToString:@"hello"]);

    id resp = @{
      @"ok": @YES,
      @"messages": @[
        @{ @"id": @"e1", @"kind": @"message", @"role": @"user", @"text": @"Alpha check certificate", @"timestampMs": @1000 },
        @{ @"id": @"e2", @"kind": @"send-message", @"role": @"assistant", @"text": @"Bravo SSL valid until 2027", @"senderName": [NSNull null], @"timestampMs": @2000 },
        @{ @"id": @"null", @"text": @"skip invalid id" },
        @"not-a-dict"
      ]
    };
    NSArray<NSDictionary *> *parsed = RBMessageDeleteParseList(resp);
    assert(parsed.count == 2);
    assert([parsed[1][@"id"] isEqualToString:@"e2"]);
    assert([parsed[1][@"senderName"] isEqualToString:@""]);

    NSDictionary *exact = RBMessageDeleteMatchEntry(parsed, @"Bravo SSL valid until 2027", nil);
    assert(exact != nil && [exact[@"id"] isEqualToString:@"e2"]);
    NSDictionary *partial = RBMessageDeleteMatchEntry(parsed, @"Alpha check", @"user");
    assert(partial != nil && [partial[@"id"] isEqualToString:@"e1"]);

    assert(RBMessageDeleteRequestBody(@"", @[@"e1"]) == nil);
    assert(RBMessageDeleteRequestBody(@"agent-1", @[]) == nil);
    assert(RBMessageDeleteRequestBody(@"agent-1", @[@"null", @"  "]) == nil);
    NSDictionary *req = RBMessageDeleteRequestBody(@"agent-1", @[@"e2", @"e1", @"e2"]);
    assert(req != nil);
    assert([req[@"agentId"] isEqualToString:@"agent-1"]);
    assert(((NSArray *)req[@"ids"]).count == 2);
  }
  return 0;
}
''', encoding='utf-8')
            subprocess.run([
                'clang', '-fobjc-arc', '-fblocks', '-Wall', '-Wextra', '-Werror',
                '-I', str(IOS_DIR),
                '-framework', 'Foundation',
                str(IOS_DIR / 'RBMessageDelete.m'),
                str(driver),
                '-o', str(bin_path),
            ], check=True)
            subprocess.run([str(bin_path)], check=True)

    def test_wiring_and_old_conversation_delete_absent(self):
        bootstrap = (IOS_DIR / 'RBBootstrap.m').read_text(encoding='utf-8')
        build_py = (IOS_DIR / 'build.py').read_text(encoding='utf-8')
        lib_h = (IOS_DIR / 'RBLibrary.h').read_text(encoding='utf-8')
        msg_m = (IOS_DIR / 'RBMessageDelete.m').read_text(encoding='utf-8')

        self.assertIn('#import "RBMessageDelete.h"', bootstrap)
        self.assertIn('RBMessageDeleteNoteTouch(touches, event);', bootstrap)
        self.assertIn('RBInstallMessageDelete();', bootstrap)
        self.assertIn("'RBMessageDelete.m'", build_py)
        self.assertIn('RBCurrentActiveChatAgentId', lib_h)
        self.assertIn('"/local/messages/list"', msg_m)
        self.assertIn('"/local/messages/delete"', msg_m)
        self.assertIn('rb_msg_delete_sheet_card', msg_m)
        self.assertIn('rb_msg_inline_root', msg_m)
        self.assertIn('rb_msg_confirm_sheet', msg_m)
        self.assertNotIn('UIAlertController', msg_m)
        self.assertNotIn('RBMessageDockView', msg_m)
        self.assertNotIn('RBMessageMultiDeleteController', msg_m)
        self.assertNotIn('RBConversationDelete', bootstrap)
        self.assertNotIn('RBConversationDelete', build_py)
        self.assertFalse((IOS_DIR / 'RBConversationDelete.h').exists())
        self.assertFalse((IOS_DIR / 'RBConversationDelete.m').exists())


if __name__ == '__main__':
    unittest.main()
