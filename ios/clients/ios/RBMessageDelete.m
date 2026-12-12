#import "RBMessageDelete.h"
#import <TargetConditionals.h>

NSString *RBMessageDeleteSafeStr(id value) {
  if (![value isKindOfClass:NSString.class]) return @"";
  NSString *trimmed = [(NSString *)value stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  if (!trimmed.length || [trimmed isEqualToString:@"null"] || [trimmed isEqualToString:@"undefined"]) {
    return @"";
  }
  return trimmed;
}

static NSString *RBNormalizeForMatch(NSString *value) {
  NSString *s = RBMessageDeleteSafeStr(value);
  if (!s.length) return @"";
  NSArray<NSString *> *parts = [s componentsSeparatedByCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  NSMutableArray<NSString *> *nonEmpty = [NSMutableArray arrayWithCapacity:parts.count];
  for (NSString *p in parts) {
    if (p.length) [nonEmpty addObject:p];
  }
  return [[nonEmpty componentsJoinedByString:@" "] lowercaseString];
}

NSArray<NSDictionary *> *RBMessageDeleteParseList(id response) {
  id rawList = nil;
  if ([response isKindOfClass:NSArray.class]) {
    rawList = response;
  } else if ([response isKindOfClass:NSDictionary.class]) {
    rawList = ((NSDictionary *)response)[@"messages"];
  }
  if (![rawList isKindOfClass:NSArray.class]) return @[];

  NSMutableArray<NSDictionary *> *out = [NSMutableArray array];
  for (id item in (NSArray *)rawList) {
    if (![item isKindOfClass:NSDictionary.class]) continue;
    NSDictionary *dict = (NSDictionary *)item;
    NSString *entryId = RBMessageDeleteSafeStr(dict[@"id"]);
    if (!entryId.length) continue;
    NSString *kind = RBMessageDeleteSafeStr(dict[@"kind"]);
    NSString *role = RBMessageDeleteSafeStr(dict[@"role"]);
    if (!role.length) {
      role = ([kind isEqualToString:@"message"] || [kind isEqualToString:@"user-attachment"]) ? @"user" : @"assistant";
    }
    NSString *text = RBMessageDeleteSafeStr(dict[@"text"]);
    if (!text.length) text = RBMessageDeleteSafeStr(dict[@"summary"]);
    NSString *senderName = RBMessageDeleteSafeStr(dict[@"senderName"]);
    double ts = [dict[@"timestampMs"] respondsToSelector:@selector(doubleValue)] ? [dict[@"timestampMs"] doubleValue] : 0.0;
    [out addObject:@{
      @"id": entryId,
      @"kind": kind,
      @"role": role,
      @"text": text,
      @"senderName": senderName,
      @"timestampMs": @(ts),
    }];
  }
  return out;
}

BOOL RBMessageDeleteIsMediaSummaryText(NSString *text) {
  NSString *norm = RBNormalizeForMatch(text);
  if (!norm.length) return NO;
  NSArray<NSString *> *prefixes = @[
    @"[图片", @"[视频", @"[音频", @"[语音", @"[文件", @"[附件",
    @"[image", @"[video", @"[audio", @"[file", @"[attachment",
  ];
  for (NSString *prefix in prefixes) {
    if ([norm hasPrefix:prefix]) return YES;
  }
  return NO;
}

static BOOL RBEntryMatchesLooseText(NSDictionary *entry, NSString *rawText) {
  NSString *needle = RBNormalizeForMatch(rawText);
  NSString *hay = RBNormalizeForMatch(entry[@"text"]);
  if (!needle.length || !hay.length) return NO;
  if ([hay isEqualToString:needle] || [hay containsString:needle]) return YES;
  if ([needle containsString:hay] && hay.length >= 6) return YES;
  if (needle.length >= 6) {
    NSString *prefix = [needle substringToIndex:MIN((NSUInteger)24, needle.length)];
    if ([hay containsString:prefix]) return YES;
  }
  return NO;
}

NSDictionary *RBMessageDeleteMatchEntry(NSArray<NSDictionary *> *messages,
                                        NSString *touchedText,
                                        NSString *roleHint) {
  if (!messages.count) return nil;
  NSString *needle = RBNormalizeForMatch(touchedText);
  if (!needle.length) return nil;
  NSString *role = RBMessageDeleteSafeStr(roleHint);

  NSDictionary *best = nil;
  NSInteger bestScore = 0;
  for (NSDictionary *entry in messages) {
    NSString *hay = RBNormalizeForMatch(entry[@"text"]);
    if (!hay.length) continue;
    NSInteger score = 0;
    if ([hay isEqualToString:needle]) {
      score = 1000;
    } else if ([hay containsString:needle]) {
      NSInteger diff = (NSInteger)labs((long)hay.length - (long)needle.length);
      score = 700 - MIN(200, diff);
    } else if ([needle containsString:hay] && hay.length >= 6) {
      score = 500 + (NSInteger)MIN((NSUInteger)200, hay.length);
    } else if (needle.length >= 6) {
      NSString *prefix = [needle substringToIndex:MIN((NSUInteger)24, needle.length)];
      if ([hay containsString:prefix]) score = 300;
    }
    if (score > 0 && role.length && [role isEqualToString:entry[@"role"]]) {
      score += 40;
    }
    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  return best;
}

NSDictionary *RBMessageDeleteResolveTouchedEntry(NSArray<NSDictionary *> *messages,
                                                 NSString *touchedText,
                                                 BOOL hasMedia,
                                                 NSString *roleHint,
                                                 NSString *aboveText,
                                                 NSString *belowText) {
  if (!messages.count) return nil;
  NSString *needle = RBNormalizeForMatch(touchedText);
  NSString *role = RBMessageDeleteSafeStr(roleHint);
  NSString *above = RBMessageDeleteSafeStr(aboveText);
  NSString *below = RBMessageDeleteSafeStr(belowText);
  if (!needle.length && !hasMedia) return nil;

  NSDictionary *best = nil;
  NSInteger bestScore = NSIntegerMin;
  NSUInteger n = messages.count;
  for (NSUInteger idx = 0; idx < n; idx++) {
    NSDictionary *entry = messages[idx];
    NSString *hay = RBNormalizeForMatch(entry[@"text"]);
    NSInteger baseScore = 0;
    if (needle.length) {
      if (!hay.length) continue;
      if ([hay isEqualToString:needle]) {
        baseScore = 1000;
      } else if ([hay containsString:needle]) {
        NSInteger diff = (NSInteger)labs((long)hay.length - (long)needle.length);
        baseScore = 700 - MIN(200, diff);
      } else if ([needle containsString:hay] && hay.length >= 6) {
        baseScore = 500 + (NSInteger)MIN((NSUInteger)200, hay.length);
      } else if (needle.length >= 6) {
        NSString *prefix = [needle substringToIndex:MIN((NSUInteger)24, needle.length)];
        if ([hay containsString:prefix]) baseScore = 300;
      }
      if (baseScore <= 0) continue;
    } else {
      NSString *kind = RBMessageDeleteSafeStr(entry[@"kind"]);
      if (RBMessageDeleteIsMediaSummaryText(entry[@"text"])) {
        baseScore = 650;
      } else if ([kind isEqualToString:@"user-attachment"] || !hay.length) {
        baseScore = 450;
      } else {
        continue;
      }
    }

    NSInteger totalScore = baseScore;
    if (role.length && [role isEqualToString:entry[@"role"]]) {
      totalScore += 45;
    }
    if (above.length) {
      for (NSUInteger b = idx + 1; b < MIN(n, idx + 5); b++) {
        if (RBEntryMatchesLooseText(messages[b], above)) {
          totalScore += 320 - ((NSInteger)b - (NSInteger)idx - 1) * 30;
          break;
        }
      }
    }
    if (below.length) {
      for (NSInteger f = (NSInteger)idx - 1; f >= MAX(0, (NSInteger)idx - 4); f--) {
        if (RBEntryMatchesLooseText(messages[(NSUInteger)f], below)) {
          totalScore += 320 - ((NSInteger)idx - 1 - f) * 30;
          break;
        }
      }
    }
    if (totalScore > bestScore) {
      bestScore = totalScore;
      best = entry;
    }
  }
  return best;
}

NSDictionary *RBMessageDeleteRequestBody(NSString *agentId, NSArray<NSString *> *ids) {
  NSString *aid = RBMessageDeleteSafeStr(agentId);
  if (!aid.length || aid.length > 128 || ![ids isKindOfClass:NSArray.class]) return nil;
  NSMutableOrderedSet<NSString *> *cleanIds = [NSMutableOrderedSet orderedSet];
  for (id raw in ids) {
    NSString *item = RBMessageDeleteSafeStr(raw);
    if (!item.length || item.length > 256) continue;
    [cleanIds addObject:item];
    if (cleanIds.count >= 200) break;
  }
  if (!cleanIds.count) return nil;
  return @{
    @"agentId": aid,
    @"ids": cleanIds.array,
  };
}

#if TARGET_OS_IPHONE

#import <QuartzCore/QuartzCore.h>
#import <UIKit/UIKit.h>
#import "RBHostAPI.h"
#import "RBLibrary.h"
#import "RBLocalize.h"
#import "RBTheme.h"

static NSString *RBLastTouchedText = @"";
static NSTimeInterval RBLastTouchTimestamp = 0.0;
static NSDictionary *RBLastTouchSnapshot = nil;
static NSTimer *RBSheetPollTimer = nil;
static NSTimer *RBBurstPollTimer = nil;
static int RBBurstTicksRemaining = 0;
static NSTimeInterval RBSuppressAttachUntil = 0.0;

static void RBPollUpstreamSheet(void);

static void RBPokeSheetBurstPoll(void) {
  RBBurstTicksRemaining = 70; // ~1.4s at 20ms cadence so delete options track Frame-1 sheet presentation
  dispatch_async(dispatch_get_main_queue(), ^{
    RBPollUpstreamSheet();
    if (RBBurstPollTimer) return;
    RBBurstPollTimer = [NSTimer scheduledTimerWithTimeInterval:0.02
                                                       repeats:YES
                                                         block:^(NSTimer *t) {
      RBPollUpstreamSheet();
      RBBurstTicksRemaining--;
      if (RBBurstTicksRemaining <= 0) {
        [t invalidate];
        if (RBBurstPollTimer == t) RBBurstPollTimer = nil;
      }
    }];
    [[NSRunLoop mainRunLoop] addTimer:RBBurstPollTimer forMode:NSRunLoopCommonModes];
  });
}

@class RBInlineMultiSelectManager;
@class RBSheetAttachment;
static RBSheetAttachment *RBActiveSheetAttachment = nil;
static RBInlineMultiSelectManager *RBActiveInlineManager = nil;

static NSString *RBExtractLabelOrText(UIView *v) {
  if (!v) return @"";
  if ([v isKindOfClass:UILabel.class]) {
    return RBMessageDeleteSafeStr(((UILabel *)v).text);
  }
  if ([v isKindOfClass:UITextView.class]) {
    return RBMessageDeleteSafeStr(((UITextView *)v).text);
  }
  NSString *lbl = RBMessageDeleteSafeStr(v.accessibilityLabel);
  if (lbl.length) return lbl;
  if ([v respondsToSelector:@selector(attributedText)]) {
    id attr = [v valueForKey:@"attributedText"];
    if ([attr isKindOfClass:NSAttributedString.class]) {
      return RBMessageDeleteSafeStr(((NSAttributedString *)attr).string);
    }
  }
  return @"";
}

static BOOL RBLooksLikeTimestampOrIcon(NSString *s) {
  if (!s.length || s.length <= 1) return YES;
  NSString *low = [s lowercaseString];
  if ([low hasPrefix:@"today "] || [low hasPrefix:@"yesterday "] ||
      [s hasPrefix:@"今天"] || [s hasPrefix:@"昨天"]) {
    return YES;
  }
  NSRegularExpression *timeRe = [NSRegularExpression regularExpressionWithPattern:@"^\\d{1,2}:\\d{2}(\\s?[APap][Mm])?$"
                                                                          options:0
                                                                            error:nil];
  if ([timeRe numberOfMatchesInString:s options:0 range:NSMakeRange(0, s.length)] > 0) return YES;
  return NO;
}

static BOOL RBViewHasVisibleMedia(UIView *v, int depth, int *visited) {
  if (!v || depth > 12 || *visited >= 72 || v.hidden || v.alpha <= 0.05) return NO;
  (*visited)++;
  if ([v isKindOfClass:UIImageView.class]) {
    UIImageView *iv = (UIImageView *)v;
    if ((iv.image != nil || v.bounds.size.width >= 48) && v.bounds.size.width >= 40 && v.bounds.size.height >= 36) {
      return YES;
    }
  }
  NSString *cls = NSStringFromClass(v.class);
  if ([cls containsString:@"Video"] || [cls containsString:@"AVPlayer"] || [cls containsString:@"Media"]) {
    if (v.bounds.size.width >= 40 && v.bounds.size.height >= 36) return YES;
  }
  for (UIView *sub in v.subviews) {
    if (RBViewHasVisibleMedia(sub, depth + 1, visited)) return YES;
  }
  return NO;
}

static void RBCollectVisibleStrings(UIView *v, NSMutableArray<NSString *> *out, int depth, int *visited) {
  if (!v || depth > 10 || *visited >= 64 || v.hidden || v.alpha <= 0.05) return;
  (*visited)++;
  NSString *s = RBExtractLabelOrText(v);
  if (s.length && !RBLooksLikeTimestampOrIcon(s) && ![out containsObject:s]) {
    [out addObject:s];
  }
  for (UIView *sub in v.subviews) {
    RBCollectVisibleStrings(sub, out, depth + 1, visited);
  }
}

static BOOL RBViewIsOurOverlay(UIView *v) {
  UIView *cur = v;
  while (cur) {
    NSString *aid = cur.accessibilityIdentifier;
    if ([aid isEqualToString:@"rb_msg_delete_sheet_card"] ||
        [aid isEqualToString:@"rb_msg_inline_root"] ||
        [aid isEqualToString:@"rb_msg_confirm_sheet"]) {
      return YES;
    }
    cur = cur.superview;
  }
  return NO;
}

static NSString *RBBestVisibleTextInView(UIView *v) {
  if (!v) return @"";
  NSMutableArray<NSString *> *found = [NSMutableArray array];
  int visited = 0;
  RBCollectVisibleStrings(v, found, 0, &visited);
  NSString *best = @"";
  for (NSString *cand in found) {
    if (cand.length > best.length) best = cand;
  }
  return best;
}

void RBMessageDeleteNoteTouch(id touchesObj, __unused id eventObj) {
  if (![touchesObj isKindOfClass:NSSet.class]) return;
  UITouch *touch = [((NSSet *)touchesObj) anyObject];
  if (![touch isKindOfClass:UITouch.class] || touch.phase != UITouchPhaseBegan) return;
  UIView *hit = touch.view;
  if (!hit || !hit.window) return;
  if (RBViewIsOurOverlay(hit)) return;

  UIWindow *win = hit.window;
  UIScrollView *enclosingScroll = nil;
  UIView *scanScroll = hit;
  while (scanScroll) {
    if ([scanScroll isKindOfClass:UIScrollView.class]) {
      CGRect sr = [scanScroll convertRect:scanScroll.bounds toView:win];
      if (sr.size.height >= win.bounds.size.height * 0.25 && sr.size.width >= win.bounds.size.width * 0.7) {
        enclosingScroll = (UIScrollView *)scanScroll;
        break;
      }
    }
    scanScroll = scanScroll.superview;
  }

  UIView *bubbleView = hit;
  UIView *cursor = hit;
  NSMutableArray<NSString *> *found = [NSMutableArray array];
  BOOL hasMedia = NO;
  for (int up = 0; up < 6 && cursor; up++) {
    int visited = 0;
    [found removeAllObjects];
    RBCollectVisibleStrings(cursor, found, 0, &visited);
    int mVisited = 0;
    BOOL curMedia = RBViewHasVisibleMedia(cursor, 0, &mVisited);
    if ((found.count > 0 || curMedia) && cursor.bounds.size.height < 460) {
      bubbleView = cursor;
      hasMedia = curMedia;
      if (found.count > 0) break;
    }
    cursor = cursor.superview;
  }
  NSString *best = @"";
  for (NSString *cand in found) {
    if (cand.length > best.length) best = cand;
  }

  NSString *roleHint = @"";
  NSString *aboveText = @"";
  NSString *belowText = @"";
  if (enclosingScroll) {
    UIView *host = enclosingScroll.subviews.firstObject;
    for (int peel = 0; peel < 4 && host && host.subviews.count == 1; peel++) {
      UIView *only = host.subviews.firstObject;
      if (only.subviews.count >= 2 && only.bounds.size.width >= enclosingScroll.bounds.size.width * 0.85) {
        host = only;
      } else {
        break;
      }
    }
    UIView *touchedRow = bubbleView;
    while (touchedRow && touchedRow.superview && touchedRow.superview != host) {
      touchedRow = touchedRow.superview;
    }
    if (touchedRow && touchedRow.superview == host) {
      if (!hasMedia) {
        int mVis = 0;
        hasMedia = RBViewHasVisibleMedia(touchedRow, 0, &mVis);
      }
      CGRect tr = [touchedRow convertRect:touchedRow.bounds toView:win];
      roleHint = tr.origin.x < (win.bounds.size.width * 0.25) ? @"assistant" : @"user";
      NSMutableArray<NSDictionary *> *ordered = [NSMutableArray array];
      for (UIView *sub in host.subviews) {
        if (sub.hidden || sub.alpha <= 0.05) continue;
        CGRect r = [sub convertRect:sub.bounds toView:win];
        if (r.size.height < 20) continue;
        NSString *t = RBBestVisibleTextInView(sub);
        if (!t.length && sub != touchedRow) continue;
        [ordered addObject:@{ @"view": sub, @"y": @(r.origin.y), @"text": t ?: @"" }];
      }
      [ordered sortUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
        return [a[@"y"] compare:b[@"y"]];
      }];
      NSInteger idx = NSNotFound;
      for (NSInteger k = 0; k < (NSInteger)ordered.count; k++) {
        if (ordered[(NSUInteger)k][@"view"] == touchedRow) { idx = k; break; }
      }
      if (idx != NSNotFound) {
        for (NSInteger u = idx - 1; u >= 0; u--) {
          NSString *cand = ordered[(NSUInteger)u][@"text"];
          if (cand.length) { aboveText = cand; break; }
        }
        for (NSInteger d = idx + 1; d < (NSInteger)ordered.count; d++) {
          NSString *cand = ordered[(NSUInteger)d][@"text"];
          if (cand.length) { belowText = cand; break; }
        }
      }
    }
  }
  if (!roleHint.length && bubbleView) {
    CGRect br = [bubbleView convertRect:bubbleView.bounds toView:win];
    roleHint = br.origin.x < (win.bounds.size.width * 0.25) ? @"assistant" : @"user";
  }

  RBPokeSheetBurstPoll();

  if (best.length || hasMedia) {
    NSTimeInterval now = NSDate.date.timeIntervalSince1970;
    RBLastTouchedText = best;
    RBLastTouchTimestamp = now;
    RBLastTouchSnapshot = @{
      @"text": best ?: @"",
      @"hasMedia": @(hasMedia),
      @"roleHint": roleHint ?: @"",
      @"aboveText": aboveText ?: @"",
      @"belowText": belowText ?: @"",
      @"ts": @(now),
    };
  }
}

#pragma mark - Centered Sand Confirmation Modal

static UIColor *RBMessageDeleteDynamicHex(uint32_t lightRgb, CGFloat lightAlpha,
                                          uint32_t darkRgb, CGFloat darkAlpha) {
  return [UIColor colorWithDynamicProvider:^UIColor *(UITraitCollection *traits) {
    uint32_t rgb = traits.userInterfaceStyle == UIUserInterfaceStyleDark ? darkRgb : lightRgb;
    CGFloat a = traits.userInterfaceStyle == UIUserInterfaceStyleDark ? darkAlpha : lightAlpha;
    return [UIColor colorWithRed:((rgb >> 16) & 0xFF) / 255.0
                           green:((rgb >> 8) & 0xFF) / 255.0
                            blue:(rgb & 0xFF) / 255.0
                           alpha:a];
  }];
}

static UIColor *RBMessageDeleteDangerFill(void) {
  return [UIColor colorWithRed:0xE7 / 255.0 green:0x2E / 255.0 blue:0x3B / 255.0 alpha:1.0];
}

static UIColor *RBMessageDeleteDangerText(void) {
  return RBMessageDeleteDynamicHex(0xCD2834, 1.0, 0xFF6161, 1.0);
}

typedef NS_ENUM(NSInteger, RBMessageDeleteGlyphKind) {
  RBMessageDeleteGlyphListChecks = 1,
  RBMessageDeleteGlyphTrash = 2,
};

static UIImage *RBMessageDeleteIconImage(RBMessageDeleteGlyphKind kind, CGFloat size) {
  NSString *code = (kind == RBMessageDeleteGlyphListChecks) ? @"\uEAB3" : @"\uEA81";
  UIFont *cursorFont = [UIFont fontWithName:@"CursorIcons16-Regular" size:size];
  UIGraphicsImageRendererFormat *fmt = [UIGraphicsImageRendererFormat preferredFormat];
  UIGraphicsImageRenderer *renderer =
      [[UIGraphicsImageRenderer alloc] initWithSize:CGSizeMake(size, size) format:fmt];
  UIImage *img = [renderer imageWithActions:^(UIGraphicsImageRendererContext *ctx) {
    if (cursorFont) {
      NSDictionary *attrs = @{
        NSFontAttributeName: cursorFont,
        NSForegroundColorAttributeName: UIColor.blackColor,
      };
      CGSize gs = [code sizeWithAttributes:attrs];
      CGRect drawR = CGRectMake((size - gs.width) * 0.5, (size - gs.height) * 0.5, gs.width, gs.height);
      [code drawInRect:drawR withAttributes:attrs];
      return;
    }
    CGFloat s = size;
    UIBezierPath *p = [UIBezierPath bezierPath];
    p.lineWidth = MAX(1.35, s * 0.088);
    p.lineCapStyle = kCGLineCapRound;
    p.lineJoinStyle = kCGLineJoinRound;
    [UIColor.blackColor setStroke];
    if (kind == RBMessageDeleteGlyphListChecks) {
      // CursorIcons list-checks outline fallback
      [p moveToPoint:CGPointMake(s * 0.14, s * 0.34)];
      [p addLineToPoint:CGPointMake(s * 0.24, s * 0.44)];
      [p addLineToPoint:CGPointMake(s * 0.39, s * 0.25)];
      [p moveToPoint:CGPointMake(s * 0.48, s * 0.34)];
      [p addLineToPoint:CGPointMake(s * 0.86, s * 0.34)];

      [p moveToPoint:CGPointMake(s * 0.14, s * 0.69)];
      [p addLineToPoint:CGPointMake(s * 0.24, s * 0.79)];
      [p addLineToPoint:CGPointMake(s * 0.39, s * 0.60)];
      [p moveToPoint:CGPointMake(s * 0.48, s * 0.69)];
      [p addLineToPoint:CGPointMake(s * 0.86, s * 0.69)];
    } else {
      // CursorIcons trash outline fallback
      [p moveToPoint:CGPointMake(s * 0.18, s * 0.28)];
      [p addLineToPoint:CGPointMake(s * 0.82, s * 0.28)];
      [p moveToPoint:CGPointMake(s * 0.38, s * 0.28)];
      [p addLineToPoint:CGPointMake(s * 0.40, s * 0.17)];
      [p addLineToPoint:CGPointMake(s * 0.60, s * 0.17)];
      [p addLineToPoint:CGPointMake(s * 0.62, s * 0.28)];
      [p moveToPoint:CGPointMake(s * 0.26, s * 0.28)];
      [p addLineToPoint:CGPointMake(s * 0.29, s * 0.79)];
      [p addQuadCurveToPoint:CGPointMake(s * 0.36, s * 0.85) controlPoint:CGPointMake(s * 0.30, s * 0.85)];
      [p addLineToPoint:CGPointMake(s * 0.64, s * 0.85)];
      [p addQuadCurveToPoint:CGPointMake(s * 0.71, s * 0.79) controlPoint:CGPointMake(s * 0.70, s * 0.85)];
      [p addLineToPoint:CGPointMake(s * 0.74, s * 0.28)];
    }
    [p stroke];
  }];
  return [img imageWithRenderingMode:UIImageRenderingModeAlwaysTemplate];
}

@interface RBMessageConfirmSheet : UIViewController
@property(nonatomic, copy) NSString *confirmTitle;
@property(nonatomic, copy) NSString *confirmQuote;
@property(nonatomic, copy) NSString *confirmBody;
@property(nonatomic, copy) NSString *confirmLabel;
@property(nonatomic, assign) BOOL danger;
@property(nonatomic, assign) BOOL singleButton;
@property(nonatomic, copy) void (^onConfirm)(void);
@property(nonatomic, strong) UIView *scrim;
@property(nonatomic, strong) UIView *panel;
@end

@implementation RBMessageConfirmSheet

+ (void)presentFrom:(UIViewController *)presenter
              title:(NSString *)title
               body:(NSString *)body
       confirmLabel:(NSString *)confirmLabel
             danger:(BOOL)danger
       singleButton:(BOOL)singleButton
          onConfirm:(void (^)(void))onConfirm {
  [self presentFrom:presenter
              title:title
              quote:nil
               body:body
       confirmLabel:confirmLabel
             danger:danger
       singleButton:singleButton
          onConfirm:onConfirm];
}

+ (void)presentFrom:(UIViewController *)presenter
              title:(NSString *)title
              quote:(NSString *)quote
               body:(NSString *)body
       confirmLabel:(NSString *)confirmLabel
             danger:(BOOL)danger
       singleButton:(BOOL)singleButton
          onConfirm:(void (^)(void))onConfirm {
  if (!presenter) return;
  UIViewController *top = presenter;
  while (top.presentedViewController && !top.presentedViewController.isBeingDismissed) {
    top = top.presentedViewController;
  }
  RBMessageConfirmSheet *vc = [RBMessageConfirmSheet new];
  vc.modalPresentationStyle = UIModalPresentationOverFullScreen;
  vc.modalTransitionStyle = UIModalTransitionStyleCrossDissolve;
  vc.confirmTitle = title ?: @"";
  vc.confirmQuote = quote ?: @"";
  vc.confirmBody = body ?: @"";
  vc.confirmLabel = confirmLabel ?: @"";
  vc.danger = danger;
  vc.singleButton = singleButton;
  vc.onConfirm = onConfirm;
  [top presentViewController:vc animated:NO completion:nil];
}

- (void)viewDidLoad {
  [super viewDidLoad];
  self.view.backgroundColor = UIColor.clearColor;
  self.view.accessibilityViewIsModal = YES;

  self.scrim = [UIView new];
  self.scrim.translatesAutoresizingMaskIntoConstraints = NO;
  self.scrim.backgroundColor = RBMessageDeleteDynamicHex(0x000000, 0.44, 0x000000, 0.58);
  self.scrim.alpha = 0;
  [self.scrim addGestureRecognizer:[[UITapGestureRecognizer alloc] initWithTarget:self action:@selector(cancelTapped)]];
  [self.view addSubview:self.scrim];

  self.panel = [UIView new];
  self.panel.translatesAutoresizingMaskIntoConstraints = NO;
  self.panel.backgroundColor = RBThemeElevated();
  self.panel.layer.cornerRadius = 20;
  if (@available(iOS 13.0, *)) {
    self.panel.layer.cornerCurve = kCACornerCurveContinuous;
  }
  self.panel.layer.borderWidth = 1.0 / UIScreen.mainScreen.scale;
  self.panel.layer.borderColor = RBThemeBorder().CGColor;
  self.panel.layer.shadowColor = UIColor.blackColor.CGColor;
  self.panel.layer.shadowOpacity = 0.16;
  self.panel.layer.shadowRadius = 22;
  self.panel.layer.shadowOffset = CGSizeMake(0, 10);
  self.panel.alpha = 0;
  self.panel.transform = CGAffineTransformMakeScale(0.95, 0.95);
  self.panel.accessibilityIdentifier = @"rb_msg_confirm_sheet";
  [self.view addSubview:self.panel];

  UILabel *titleLbl = [UILabel new];
  titleLbl.translatesAutoresizingMaskIntoConstraints = NO;
  titleLbl.font = RBThemeFont(17, UIFontWeightSemibold);
  titleLbl.textColor = RBThemeTextPrimary();
  titleLbl.numberOfLines = 0;
  titleLbl.text = self.confirmTitle;
  [self.panel addSubview:titleLbl];

  UIView *lastAnchor = titleLbl;
  if (self.confirmQuote.length) {
    UIView *quoteWrap = [UIView new];
    quoteWrap.translatesAutoresizingMaskIntoConstraints = NO;
    quoteWrap.backgroundColor = RBThemeSecondaryFill();
    quoteWrap.layer.cornerRadius = 12;
    if (@available(iOS 13.0, *)) quoteWrap.layer.cornerCurve = kCACornerCurveContinuous;
    [self.panel addSubview:quoteWrap];

    UILabel *quoteLbl = [UILabel new];
    quoteLbl.translatesAutoresizingMaskIntoConstraints = NO;
    quoteLbl.font = RBThemeFont(13.5, UIFontWeightRegular);
    quoteLbl.textColor = RBThemeTextPrimary();
    quoteLbl.numberOfLines = 2;
    quoteLbl.lineBreakMode = NSLineBreakByTruncatingTail;
    quoteLbl.text = [NSString stringWithFormat:@"“%@”", self.confirmQuote];
    [quoteWrap addSubview:quoteLbl];

    [NSLayoutConstraint activateConstraints:@[
      [quoteWrap.topAnchor constraintEqualToAnchor:titleLbl.bottomAnchor constant:12],
      [quoteWrap.leadingAnchor constraintEqualToAnchor:self.panel.leadingAnchor constant:20],
      [quoteWrap.trailingAnchor constraintEqualToAnchor:self.panel.trailingAnchor constant:-20],
      [quoteLbl.topAnchor constraintEqualToAnchor:quoteWrap.topAnchor constant:9],
      [quoteLbl.bottomAnchor constraintEqualToAnchor:quoteWrap.bottomAnchor constant:-9],
      [quoteLbl.leadingAnchor constraintEqualToAnchor:quoteWrap.leadingAnchor constant:12],
      [quoteLbl.trailingAnchor constraintEqualToAnchor:quoteWrap.trailingAnchor constant:-12],
    ]];
    lastAnchor = quoteWrap;
  }

  UILabel *bodyLbl = [UILabel new];
  bodyLbl.translatesAutoresizingMaskIntoConstraints = NO;
  bodyLbl.font = RBThemeFont(14, UIFontWeightRegular);
  bodyLbl.textColor = RBThemeTextSecondary();
  bodyLbl.numberOfLines = 0;
  bodyLbl.text = self.confirmBody;
  [self.panel addSubview:bodyLbl];

  UIStackView *buttons = [UIStackView new];
  buttons.translatesAutoresizingMaskIntoConstraints = NO;
  buttons.axis = UILayoutConstraintAxisHorizontal;
  buttons.spacing = 10;
  buttons.distribution = UIStackViewDistributionFillEqually;
  [self.panel addSubview:buttons];

  if (!self.singleButton) {
    UIButton *cancelBtn = [UIButton buttonWithType:UIButtonTypeSystem];
    RBThemeStyleButton(cancelBtn, RBL(@"取消", @"Cancel"), NO);
    cancelBtn.layer.cornerRadius = 21;
    cancelBtn.accessibilityIdentifier = @"rb_msg_confirm_cancel";
    [cancelBtn addTarget:self action:@selector(cancelTapped) forControlEvents:UIControlEventTouchUpInside];
    [cancelBtn.heightAnchor constraintEqualToConstant:42].active = YES;
    [buttons addArrangedSubview:cancelBtn];
  }

  UIButton *okBtn = [UIButton buttonWithType:UIButtonTypeSystem];
  RBThemeStyleButton(okBtn, self.confirmLabel, YES);
  if (self.danger) {
    UIButtonConfiguration *cfg = okBtn.configuration;
    if (cfg) {
      cfg.baseBackgroundColor = RBMessageDeleteDangerFill();
      cfg.baseForegroundColor = UIColor.whiteColor;
      cfg.background.backgroundColor = RBMessageDeleteDangerFill();
      okBtn.configuration = cfg;
    } else {
      okBtn.backgroundColor = RBMessageDeleteDangerFill();
      [okBtn setTitleColor:UIColor.whiteColor forState:UIControlStateNormal];
    }
  }
  okBtn.layer.cornerRadius = 21;
  okBtn.accessibilityIdentifier = @"rb_msg_confirm_action";
  [okBtn addTarget:self action:@selector(confirmTapped) forControlEvents:UIControlEventTouchUpInside];
  [okBtn.heightAnchor constraintEqualToConstant:42].active = YES;
  [buttons addArrangedSubview:okBtn];

  CGFloat cardW = MIN(320.0, MAX(240.0, UIScreen.mainScreen.bounds.size.width - 48.0));
  [NSLayoutConstraint activateConstraints:@[
    [self.scrim.topAnchor constraintEqualToAnchor:self.view.topAnchor],
    [self.scrim.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
    [self.scrim.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
    [self.scrim.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],

    [self.panel.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
    [self.panel.centerYAnchor constraintEqualToAnchor:self.view.centerYAnchor],
    [self.panel.widthAnchor constraintEqualToConstant:cardW],

    [titleLbl.topAnchor constraintEqualToAnchor:self.panel.topAnchor constant:20],
    [titleLbl.leadingAnchor constraintEqualToAnchor:self.panel.leadingAnchor constant:20],
    [titleLbl.trailingAnchor constraintEqualToAnchor:self.panel.trailingAnchor constant:-20],

    [bodyLbl.topAnchor constraintEqualToAnchor:lastAnchor.bottomAnchor constant:8],
    [bodyLbl.leadingAnchor constraintEqualToAnchor:self.panel.leadingAnchor constant:20],
    [bodyLbl.trailingAnchor constraintEqualToAnchor:self.panel.trailingAnchor constant:-20],

    [buttons.topAnchor constraintEqualToAnchor:bodyLbl.bottomAnchor constant:20],
    [buttons.leadingAnchor constraintEqualToAnchor:self.panel.leadingAnchor constant:20],
    [buttons.trailingAnchor constraintEqualToAnchor:self.panel.trailingAnchor constant:-20],
    [buttons.bottomAnchor constraintEqualToAnchor:self.panel.bottomAnchor constant:-20],
  ]];
}

- (void)viewDidAppear:(BOOL)animated {
  [super viewDidAppear:animated];
  [UIView animateWithDuration:0.20
                        delay:0
       usingSpringWithDamping:0.9
        initialSpringVelocity:0.3
                      options:UIViewAnimationOptionCurveEaseOut
                   animations:^{
    self.scrim.alpha = 1.0;
    self.panel.alpha = 1.0;
    self.panel.transform = CGAffineTransformIdentity;
  } completion:nil];
}

- (void)dismissSheetWithCompletion:(void (^)(void))done {
  [UIView animateWithDuration:0.16 animations:^{
    self.scrim.alpha = 0;
    self.panel.alpha = 0;
    self.panel.transform = CGAffineTransformMakeScale(0.95, 0.95);
  } completion:^(__unused BOOL finished) {
    [self dismissViewControllerAnimated:NO completion:done];
  }];
}

- (void)cancelTapped {
  [self dismissSheetWithCompletion:nil];
}

- (void)confirmTapped {
  void (^cb)(void) = self.onConfirm;
  [self dismissSheetWithCompletion:^{
    if (cb) cb();
  }];
}

@end

static void RBShowMessageErrorSheet(NSString *title, NSString *message) {
  [RBMessageConfirmSheet presentFrom:RBTopController()
                               title:title
                                body:message
                        confirmLabel:RBL(@"好", @"OK")
                              danger:NO
                        singleButton:YES
                           onConfirm:nil];
}

#pragma mark - In-Place Conversation List Inline Multi-Select

@interface RBInlineMultiSelectManager : NSObject <UIGestureRecognizerDelegate>
@property(nonatomic, copy) NSString *agentId;
@property(nonatomic, copy) NSArray<NSDictionary *> *messages;
@property(nonatomic, strong) NSMutableSet<NSString *> *selectedIds;
@property(nonatomic, weak) UIWindow *hostWindow;
@property(nonatomic, weak) UIScrollView *chatScrollView;
@property(nonatomic, strong) UIView *inlineRoot;
@property(nonatomic, strong) UIView *checkboxLayer;
@property(nonatomic, strong) UIView *topBar;
@property(nonatomic, strong) UILabel *headerPillLabel;
@property(nonatomic, strong) UIView *bottomBar;
@property(nonatomic, strong) UIView *bottomCapsule;
@property(nonatomic, strong) UILabel *countLabel;
@property(nonatomic, strong) UIButton *selectAllButton;
@property(nonatomic, strong) UIButton *deleteButton;
@property(nonatomic, strong) UITapGestureRecognizer *rowTapRecognizer;
@property(nonatomic, strong) CADisplayLink *displayLink;
@property(nonatomic, strong) NSMapTable<UIView *, NSNumber *> *shiftedRows;
@property(nonatomic, strong) NSMutableArray<UIView *> *rowViews;
@property(nonatomic, strong) NSMutableArray<NSString *> *rowEntryIds;
@property(nonatomic, strong) NSMutableArray<UIImageView *> *checkboxPool;
@property(nonatomic, assign) BOOL deleting;
- (BOOL)enter;
- (void)exit;
@end

static void RBCollectScrollViewsInView(UIView *v, NSMutableArray<UIScrollView *> *out, int depth) {
  if (!v || depth > 24 || v.hidden || v.alpha <= 0.05) return;
  if (RBViewIsOurOverlay(v)) return;
  if ([v isKindOfClass:UIScrollView.class]) {
    [out addObject:(UIScrollView *)v];
  }
  for (UIView *sub in v.subviews) {
    RBCollectScrollViewsInView(sub, out, depth + 1);
  }
}

static UIScrollView *RBFindChatScrollViewInWindow(UIWindow *win) {
  if (!win) return nil;
  NSMutableArray<UIScrollView *> *candidates = [NSMutableArray array];
  RBCollectScrollViewsInView(win, candidates, 0);

  UIScrollView *best = nil;
  CGFloat bestArea = 0;
  for (UIScrollView *sv in candidates) {
    CGRect r = [sv convertRect:sv.bounds toView:win];
    if (r.size.height < win.bounds.size.height * 0.25 || r.size.width < win.bounds.size.width * 0.7) continue;
    CGFloat area = r.size.width * r.size.height;
    if (area > bestArea) {
      bestArea = area;
      best = sv;
    }
  }
  return best;
}

@implementation RBInlineMultiSelectManager

- (instancetype)initWithAgentId:(NSString *)agentId
                       messages:(NSArray<NSDictionary *> *)messages
                    preselectId:(NSString *)preselectId {
  self = [super init];
  if (self) {
    _agentId = [agentId copy];
    _messages = [messages copy];
    _selectedIds = [NSMutableSet set];
    if (preselectId.length) [_selectedIds addObject:preselectId];
    _shiftedRows = [NSMapTable weakToStrongObjectsMapTable];
    _rowViews = [NSMutableArray array];
    _rowEntryIds = [NSMutableArray array];
    _checkboxPool = [NSMutableArray array];
  }
  return self;
}

- (BOOL)enter {
  UIViewController *top = RBTopController();
  UIWindow *win = top.view.window;
  if (!win) return NO;
  UIScrollView *scroll = RBFindChatScrollViewInWindow(win);
  if (!scroll) return NO;

  self.hostWindow = win;
  self.chatScrollView = scroll;

  UIView *root = [[UIView alloc] initWithFrame:win.bounds];
  root.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
  root.accessibilityIdentifier = @"rb_msg_inline_root";
  root.backgroundColor = UIColor.clearColor;
  self.inlineRoot = root;

  // Transparent passthrough layer holding visual checkbox circles in the left gutter, clipped cleanly between bars
  UIView *cbLayer = [[UIView alloc] initWithFrame:win.bounds];
  cbLayer.clipsToBounds = YES;
  cbLayer.userInteractionEnabled = NO;
  self.checkboxLayer = cbLayer;
  [root addSubview:cbLayer];

  [self buildTopBarInRoot:root];
  [self buildBottomBarInRoot:root];
  [win addSubview:root];

  UITapGestureRecognizer *tap = [[UITapGestureRecognizer alloc] initWithTarget:self action:@selector(handleChatTap:)];
  tap.cancelsTouchesInView = YES;
  tap.delegate = self;
  [scroll addGestureRecognizer:tap];
  self.rowTapRecognizer = tap;

  self.displayLink = [CADisplayLink displayLinkWithTarget:self selector:@selector(syncFrame)];
  [self.displayLink addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];

  [self updateBottomBar];
  [self syncFrame];
  return YES;
}

- (void)exit {
  [self.displayLink invalidate];
  self.displayLink = nil;
  if (self.rowTapRecognizer && self.chatScrollView) {
    [self.chatScrollView removeGestureRecognizer:self.rowTapRecognizer];
  }
  self.rowTapRecognizer = nil;
  for (UIView *v in self.shiftedRows) {
    v.transform = CGAffineTransformIdentity;
  }
  [self.shiftedRows removeAllObjects];
  [self.inlineRoot removeFromSuperview];
  self.inlineRoot = nil;
  self.checkboxLayer = nil;
  self.topBar = nil;
  self.headerPillLabel = nil;
  self.bottomBar = nil;
  self.bottomCapsule = nil;
  [self.rowViews removeAllObjects];
  [self.rowEntryIds removeAllObjects];
  [self.checkboxPool removeAllObjects];
}

static void RBStyleFloatingSandPill(UIView *v, CGFloat radius) {
  v.backgroundColor = RBMessageDeleteDynamicHex(0xFFFFFF, 0.97, 0x26262A, 0.96);
  v.layer.cornerRadius = radius;
  if (@available(iOS 13.0, *)) v.layer.cornerCurve = kCACornerCurveContinuous;
  v.layer.borderWidth = 1.0 / UIScreen.mainScreen.scale;
  v.layer.borderColor = RBThemeBorder().CGColor;
  v.layer.shadowColor = UIColor.blackColor.CGColor;
  v.layer.shadowOpacity = 0.08;
  v.layer.shadowRadius = 8;
  v.layer.shadowOffset = CGSizeMake(0, 2);
}

- (void)buildTopBarInRoot:(UIView *)root {
  UIView *top = [UIView new];
  top.translatesAutoresizingMaskIntoConstraints = NO;
  top.accessibilityIdentifier = @"rb_msg_top_bar";
  top.backgroundColor = RBThemeChrome();
  self.topBar = top;
  [root addSubview:top];

  UIButton *closeBtn = [UIButton buttonWithType:UIButtonTypeSystem];
  closeBtn.translatesAutoresizingMaskIntoConstraints = NO;
  RBStyleFloatingSandPill(closeBtn, 22);
  closeBtn.tintColor = RBThemeTextPrimary();
  [closeBtn setImage:[RBGlyphImage(RBGlyphClose, 18, 1.9) imageWithRenderingMode:UIImageRenderingModeAlwaysTemplate]
            forState:UIControlStateNormal];
  closeBtn.accessibilityIdentifier = @"rb_msg_cancel_multi_top";
  [closeBtn addTarget:self action:@selector(cancelTapped) forControlEvents:UIControlEventTouchUpInside];
  [top addSubview:closeBtn];

  UIView *headerPill = [UIView new];
  headerPill.translatesAutoresizingMaskIntoConstraints = NO;
  RBStyleFloatingSandPill(headerPill, 22);
  [top addSubview:headerPill];

  UILabel *headerLbl = [UILabel new];
  headerLbl.translatesAutoresizingMaskIntoConstraints = NO;
  headerLbl.font = RBThemeFont(15, UIFontWeightSemibold);
  headerLbl.textColor = RBThemeTextPrimary();
  self.headerPillLabel = headerLbl;
  [headerPill addSubview:headerLbl];

  UIButton *selAll = [UIButton buttonWithType:UIButtonTypeSystem];
  selAll.translatesAutoresizingMaskIntoConstraints = NO;
  RBStyleFloatingSandPill(selAll, 22);
  selAll.titleLabel.font = RBThemeFont(14.5, UIFontWeightSemibold);
  [selAll setTitleColor:RBThemeTextPrimary() forState:UIControlStateNormal];
  selAll.contentEdgeInsets = UIEdgeInsetsMake(0, 16, 0, 16);
  selAll.accessibilityIdentifier = @"rb_msg_select_all";
  [selAll addTarget:self action:@selector(toggleSelectAll) forControlEvents:UIControlEventTouchUpInside];
  self.selectAllButton = selAll;
  [top addSubview:selAll];

  [NSLayoutConstraint activateConstraints:@[
    [top.topAnchor constraintEqualToAnchor:root.topAnchor],
    [top.leadingAnchor constraintEqualToAnchor:root.leadingAnchor],
    [top.trailingAnchor constraintEqualToAnchor:root.trailingAnchor],

    [closeBtn.topAnchor constraintEqualToAnchor:root.safeAreaLayoutGuide.topAnchor constant:6],
    [closeBtn.leadingAnchor constraintEqualToAnchor:top.leadingAnchor constant:16],
    [closeBtn.widthAnchor constraintEqualToConstant:44],
    [closeBtn.heightAnchor constraintEqualToConstant:44],
    [closeBtn.bottomAnchor constraintEqualToAnchor:top.bottomAnchor constant:-10],

    [headerPill.centerYAnchor constraintEqualToAnchor:closeBtn.centerYAnchor],
    [headerPill.leadingAnchor constraintEqualToAnchor:closeBtn.trailingAnchor constant:10],
    [headerPill.heightAnchor constraintEqualToConstant:44],
    [headerLbl.leadingAnchor constraintEqualToAnchor:headerPill.leadingAnchor constant:16],
    [headerLbl.trailingAnchor constraintEqualToAnchor:headerPill.trailingAnchor constant:-16],
    [headerLbl.centerYAnchor constraintEqualToAnchor:headerPill.centerYAnchor],

    [selAll.centerYAnchor constraintEqualToAnchor:closeBtn.centerYAnchor],
    [selAll.trailingAnchor constraintEqualToAnchor:top.trailingAnchor constant:-16],
    [selAll.heightAnchor constraintEqualToConstant:44],
  ]];
}

- (void)buildBottomBarInRoot:(UIView *)root {
  UIView *bar = [UIView new];
  bar.translatesAutoresizingMaskIntoConstraints = NO;
  bar.backgroundColor = RBThemeChrome();
  bar.accessibilityIdentifier = @"rb_msg_inline_bar";
  self.bottomBar = bar;
  [root addSubview:bar];

  UIView *capsule = [UIView new];
  capsule.translatesAutoresizingMaskIntoConstraints = NO;
  RBStyleFloatingSandPill(capsule, 28);
  self.bottomCapsule = capsule;
  [bar addSubview:capsule];

  UIButton *cancelBtn = [UIButton buttonWithType:UIButtonTypeSystem];
  cancelBtn.translatesAutoresizingMaskIntoConstraints = NO;
  RBThemeStyleButton(cancelBtn, RBL(@"取消", @"Cancel"), NO);
  cancelBtn.contentEdgeInsets = UIEdgeInsetsMake(0, 16, 0, 16);
  cancelBtn.layer.cornerRadius = 19;
  cancelBtn.accessibilityIdentifier = @"rb_msg_cancel_multi";
  [cancelBtn addTarget:self action:@selector(cancelTapped) forControlEvents:UIControlEventTouchUpInside];
  [capsule addSubview:cancelBtn];

  UILabel *cnt = [UILabel new];
  cnt.translatesAutoresizingMaskIntoConstraints = NO;
  cnt.font = RBThemeFont(13.5, UIFontWeightMedium);
  cnt.textColor = RBThemeTextSecondary();
  cnt.textAlignment = NSTextAlignmentCenter;
  self.countLabel = cnt;
  [capsule addSubview:cnt];

  UIButton *del = [UIButton buttonWithType:UIButtonTypeSystem];
  del.translatesAutoresizingMaskIntoConstraints = NO;
  del.titleLabel.font = RBThemeFont(14, UIFontWeightSemibold);
  del.layer.cornerRadius = 19;
  del.contentEdgeInsets = UIEdgeInsetsMake(0, 18, 0, 18);
  del.accessibilityIdentifier = @"rb_msg_delete_confirm_multi";
  [del setTitleColor:UIColor.whiteColor forState:UIControlStateNormal];
  [del addTarget:self action:@selector(deleteTapped) forControlEvents:UIControlEventTouchUpInside];
  self.deleteButton = del;
  [capsule addSubview:del];

  [NSLayoutConstraint activateConstraints:@[
    [bar.leadingAnchor constraintEqualToAnchor:root.leadingAnchor],
    [bar.trailingAnchor constraintEqualToAnchor:root.trailingAnchor],
    [bar.bottomAnchor constraintEqualToAnchor:root.bottomAnchor],

    [capsule.topAnchor constraintEqualToAnchor:bar.topAnchor constant:16],
    [capsule.leadingAnchor constraintEqualToAnchor:bar.leadingAnchor constant:16],
    [capsule.trailingAnchor constraintEqualToAnchor:bar.trailingAnchor constant:-16],
    [capsule.heightAnchor constraintEqualToConstant:56],
    [capsule.bottomAnchor constraintEqualToAnchor:root.safeAreaLayoutGuide.bottomAnchor constant:-10],

    [cancelBtn.leadingAnchor constraintEqualToAnchor:capsule.leadingAnchor constant:9],
    [cancelBtn.centerYAnchor constraintEqualToAnchor:capsule.centerYAnchor],
    [cancelBtn.heightAnchor constraintEqualToConstant:38],

    [cnt.leadingAnchor constraintGreaterThanOrEqualToAnchor:cancelBtn.trailingAnchor constant:8],
    [cnt.trailingAnchor constraintLessThanOrEqualToAnchor:del.leadingAnchor constant:-8],
    [cnt.centerXAnchor constraintEqualToAnchor:capsule.centerXAnchor],
    [cnt.centerYAnchor constraintEqualToAnchor:capsule.centerYAnchor],

    [del.trailingAnchor constraintEqualToAnchor:capsule.trailingAnchor constant:-9],
    [del.centerYAnchor constraintEqualToAnchor:capsule.centerYAnchor],
    [del.heightAnchor constraintEqualToConstant:38],
  ]];
}

- (void)syncFrame {
  UIWindow *win = self.hostWindow;
  UIScrollView *sv = self.chatScrollView;
  if (!win || !sv || !sv.window || !self.inlineRoot.superview) {
    [self exit];
    if (RBActiveInlineManager == self) RBActiveInlineManager = nil;
    return;
  }

  UIView *host = sv.subviews.firstObject;
  for (int peel = 0; peel < 4 && host && host.subviews.count == 1; peel++) {
    UIView *only = host.subviews.firstObject;
    if (only.subviews.count >= 2 && only.bounds.size.width >= sv.bounds.size.width * 0.85) {
      host = only;
    } else {
      break;
    }
  }
  if (!host) return;

  CGFloat barTopY = self.bottomCapsule.frame.origin.y > 100
      ? (self.bottomBar.frame.origin.y + self.bottomCapsule.frame.origin.y - 6)
      : (self.bottomBar.frame.origin.y > 100 ? self.bottomBar.frame.origin.y : (win.bounds.size.height - 96));
  CGFloat topBarMax = (self.topBar && self.topBar.frame.size.height > 10)
      ? CGRectGetMaxY(self.topBar.frame)
      : 64.0;
  CGFloat minTopY = MAX(topBarMax, [sv convertRect:sv.bounds toView:win].origin.y);
  CGRect clipFrame = CGRectMake(0.0, minTopY, win.bounds.size.width, MAX(0.0, barTopY - minTopY));
  if (!CGRectEqualToRect(self.checkboxLayer.frame, clipFrame)) {
    self.checkboxLayer.frame = clipFrame;
  }

  NSMutableArray<UIView *> *nextViews = [NSMutableArray array];
  NSMutableArray<NSString *> *nextIds = [NSMutableArray array];
  NSMutableSet<NSString *> *usedIds = [NSMutableSet set];

  NSMutableArray<NSMutableDictionary *> *rawRows = [NSMutableArray array];
  for (UIView *row in host.subviews) {
    if (row.hidden || row.alpha <= 0.05) continue;
    CGRect r = [row convertRect:row.bounds toView:win];
    if (r.size.height < 22 || CGRectGetMaxY(r) <= minTopY || r.origin.y >= barTopY) continue;
    NSMutableArray<NSString *> *parts = [NSMutableArray array];
    int visited = 0;
    RBCollectVisibleStrings(row, parts, 0, &visited);
    NSString *joined = [parts componentsJoinedByString:@" "];
    int mVisited = 0;
    BOOL hasMedia = RBViewHasVisibleMedia(row, 0, &mVisited);
    if (!joined.length && !hasMedia) continue;

    BOOL isLeft = NO;
    BOOL wasShifted = [[self.shiftedRows objectForKey:row] boolValue];
    CGFloat unshiftedX = r.origin.x - (wasShifted ? 36.0 : 0.0);
    if (unshiftedX < 52.0) isLeft = YES;

    if (isLeft) {
      if (!wasShifted) {
        row.transform = CGAffineTransformMakeTranslation(36.0, 0);
        [self.shiftedRows setObject:@YES forKey:row];
      }
    } else if (wasShifted) {
      row.transform = CGAffineTransformIdentity;
      [self.shiftedRows setObject:@NO forKey:row];
    }

    CGRect visR = [row convertRect:row.bounds toView:win];
    NSDictionary *matched = nil;
    if (joined.length) {
      NSDictionary *cand = RBMessageDeleteMatchEntry(self.messages, joined, isLeft ? @"assistant" : @"user");
      if (cand && ![usedIds containsObject:cand[@"id"]]) {
        // Defer duplicates to monotonic neighbor pass below; lock unique matches first
        NSUInteger dupCount = 0;
        for (NSDictionary *entry in self.messages) {
          if (RBEntryMatchesLooseText(entry, joined)) dupCount++;
        }
        if (dupCount <= 1) {
          matched = cand;
          [usedIds addObject:cand[@"id"]];
        }
      }
    }
    [rawRows addObject:[@{
      @"view": row,
      @"rect": [NSValue valueWithCGRect:visR],
      @"text": joined ?: @"",
      @"hasMedia": @(hasMedia),
      @"roleHint": isLeft ? @"assistant" : @"user",
      @"match": matched ?: NSNull.null,
    } mutableCopy]];
  }

  [rawRows sortUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
    CGFloat ya = [a[@"rect"] CGRectValue].origin.y;
    CGFloat yb = [b[@"rect"] CGRectValue].origin.y;
    if (ya < yb) return NSOrderedAscending;
    if (ya > yb) return NSOrderedDescending;
    return NSOrderedSame;
  }];

  // Pass 2 & 3: Monotonic bottom-up resolution (self.messages is newest-first: [0]=bottom, [N-1]=top)
  NSInteger lowerBound = 0;
  for (NSInteger i = (NSInteger)rawRows.count - 1; i >= 0; i--) {
    NSMutableDictionary *item = rawRows[(NSUInteger)i];
    if (item[@"match"] != NSNull.null) {
      NSInteger foundIdx = (NSInteger)[self.messages indexOfObjectIdenticalTo:item[@"match"]];
      if (foundIdx != NSNotFound) lowerBound = foundIdx + 1;
      continue;
    }
    NSInteger upperBound = (NSInteger)self.messages.count - 1;
    for (NSInteger k = i - 1; k >= 0; k--) {
      id prevM = rawRows[(NSUInteger)k][@"match"];
      if (prevM != NSNull.null) {
        NSInteger pIdx = (NSInteger)[self.messages indexOfObjectIdenticalTo:prevM];
        if (pIdx != NSNotFound) { upperBound = pIdx - 1; break; }
      }
    }

    NSString *rowText = item[@"text"];
    BOOL hasMedia = [item[@"hasMedia"] boolValue];
    NSString *roleHint = item[@"roleHint"];
    NSDictionary *bestCand = nil;
    NSInteger bestScore = -1;
    for (NSInteger j = MAX(0, lowerBound); j <= MIN(upperBound, (NSInteger)self.messages.count - 1); j++) {
      NSDictionary *cand = self.messages[(NSUInteger)j];
      NSString *cid = RBMessageDeleteSafeStr(cand[@"id"]);
      if (!cid.length || [usedIds containsObject:cid]) continue;
      NSInteger score = -1;
      if (rowText.length && RBEntryMatchesLooseText(cand, rowText)) {
        score = 800;
      } else if (hasMedia) {
        NSString *kind = RBMessageDeleteSafeStr(cand[@"kind"]);
        if (RBMessageDeleteIsMediaSummaryText(cand[@"text"])) {
          score = 650;
        } else if ([kind isEqualToString:@"user-attachment"] || !RBMessageDeleteSafeStr(cand[@"text"]).length) {
          score = 450;
        }
      }
      if (score < 0) continue;
      if ([roleHint isEqualToString:cand[@"role"]]) score += 50;
      if (score > bestScore) {
        bestScore = score;
        bestCand = cand;
        if (score >= 850) break;
      }
    }
    if (bestCand) {
      [usedIds addObject:bestCand[@"id"]];
      item[@"match"] = bestCand;
      NSInteger chosenIdx = (NSInteger)[self.messages indexOfObjectIdenticalTo:bestCand];
      if (chosenIdx != NSNotFound) lowerBound = chosenIdx + 1;
    }
  }

  NSUInteger cbIdx = 0;
  for (NSDictionary *item in rawRows) {
    id m = item[@"match"];
    if (m == NSNull.null) continue;
    NSString *mid = RBMessageDeleteSafeStr(m[@"id"]);
    if (!mid.length) continue;
    CGRect r = [item[@"rect"] CGRectValue];
    CGFloat cy = r.size.height <= 64.0 ? CGRectGetMidY(r) : MIN(CGRectGetMaxY(r) - 18.0, r.origin.y + 24.0);
    CGFloat localCy = cy - minTopY;

    [nextViews addObject:item[@"view"]];
    [nextIds addObject:mid];

    UIImageView *cb = nil;
    if (cbIdx < self.checkboxPool.count) {
      cb = self.checkboxPool[cbIdx];
    } else {
      cb = [[UIImageView alloc] initWithFrame:CGRectMake(0, 0, 22, 22)];
      cb.contentMode = UIViewContentModeCenter;
      cb.layer.cornerRadius = 11.0;
      [self.checkboxPool addObject:cb];
      [self.checkboxLayer addSubview:cb];
    }
    cb.hidden = NO;
    cb.frame = CGRectMake(12.0, localCy - 11.0, 22.0, 22.0);
    BOOL checked = [self.selectedIds containsObject:mid];
    if (checked) {
      cb.backgroundColor = RBThemePrimaryButton();
      cb.layer.borderWidth = 0;
      cb.image = [RBGlyphImage(RBGlyphCheck, 13, 2.3) imageWithRenderingMode:UIImageRenderingModeAlwaysTemplate];
      cb.tintColor = RBThemeOnPrimaryButton();
    } else {
      cb.backgroundColor = RBThemeElevated();
      cb.layer.borderWidth = 1.5;
      cb.layer.borderColor = RBMessageDeleteDynamicHex(0xC7C7CC, 1.0, 0x52525B, 1.0).CGColor;
      cb.image = nil;
    }
    cb.accessibilityIdentifier = [NSString stringWithFormat:@"rb_msg_cb_%@", mid];
    cbIdx++;
  }
  while (cbIdx < self.checkboxPool.count) {
    self.checkboxPool[cbIdx].hidden = YES;
    cbIdx++;
  }

  [self.rowViews setArray:nextViews];
  [self.rowEntryIds setArray:nextIds];
}

- (BOOL)gestureRecognizer:(UIGestureRecognizer *)gestureRecognizer shouldReceiveTouch:(UITouch *)touch {
  CGPoint pt = [touch locationInView:self.inlineRoot];
  if (self.topBar && pt.y <= CGRectGetMaxY(self.topBar.frame)) return NO;
  if (self.bottomBar && pt.y >= self.bottomBar.frame.origin.y) return NO;
  return YES;
}

- (void)handleChatTap:(UITapGestureRecognizer *)tap {
  if (self.deleting || tap.state != UIGestureRecognizerStateEnded) return;
  CGPoint winPt = [tap locationInView:self.hostWindow];
  if (self.topBar && winPt.y <= CGRectGetMaxY(self.topBar.frame)) return;
  if (self.bottomBar && winPt.y >= self.bottomBar.frame.origin.y) return;

  for (NSUInteger i = 0; i < self.rowViews.count && i < self.rowEntryIds.count; i++) {
    UIView *rv = self.rowViews[i];
    CGRect r = [rv convertRect:rv.bounds toView:self.hostWindow];
    if (winPt.y >= r.origin.y - 4 && winPt.y <= CGRectGetMaxY(r) + 4) {
      NSString *mid = self.rowEntryIds[i];
      if ([self.selectedIds containsObject:mid]) [self.selectedIds removeObject:mid];
      else [self.selectedIds addObject:mid];
      if (@available(iOS 10.0, *)) {
        UIImpactFeedbackGenerator *haptic = [[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleLight];
        [haptic impactOccurred];
      }
      [self updateBottomBar];
      [self syncFrame];
      return;
    }
  }
}

- (void)updateBottomBar {
  NSUInteger n = self.selectedIds.count;
  if (self.headerPillLabel) {
    self.headerPillLabel.text = n > 0
        ? [NSString stringWithFormat:RBL(@"已选 %lu 条", @"%lu selected"), (unsigned long)n]
        : RBL(@"选择消息", @"Select messages");
  }
  self.countLabel.text = n > 0
      ? [NSString stringWithFormat:RBL(@"已选 %lu 条", @"%lu selected"), (unsigned long)n]
      : RBL(@"轻点消息进行选择", @"Tap to select");
  NSString *btnTitle = n > 0
      ? [NSString stringWithFormat:RBL(@"删除 (%lu)", @"Delete (%lu)"), (unsigned long)n]
      : RBL(@"删除", @"Delete");
  [self.deleteButton setTitle:btnTitle forState:UIControlStateNormal];
  BOOL canDelete = (n > 0 && !self.deleting);
  self.deleteButton.enabled = canDelete;
  self.deleteButton.backgroundColor = canDelete ? RBMessageDeleteDangerFill() : RBThemeSecondaryFill();
  [self.deleteButton setTitleColor:(canDelete ? UIColor.whiteColor : RBThemeTextMuted()) forState:UIControlStateNormal];

  BOOL allSelected = (self.messages.count > 0 && n == self.messages.count);
  [self.selectAllButton setTitle:(allSelected ? RBL(@"取消全选", @"Deselect all") : RBL(@"全选", @"Select all"))
                        forState:UIControlStateNormal];
}

- (void)cancelTapped {
  if (self.deleting) return;
  [self exit];
  if (RBActiveInlineManager == self) RBActiveInlineManager = nil;
}

- (void)toggleSelectAll {
  if (self.deleting) return;
  if (self.selectedIds.count == self.messages.count) {
    [self.selectedIds removeAllObjects];
  } else {
    for (NSDictionary *m in self.messages) {
      NSString *mid = RBMessageDeleteSafeStr(m[@"id"]);
      if (mid.length) [self.selectedIds addObject:mid];
    }
  }
  [self updateBottomBar];
  [self syncFrame];
}

- (void)deleteTapped {
  if (self.deleting || !self.selectedIds.count) return;
  NSUInteger count = self.selectedIds.count;
  NSString *title = count == 1
      ? RBL(@"删除选中消息？", @"Delete selected message?")
      : [NSString stringWithFormat:RBL(@"删除选中的 %lu 条消息？", @"Delete %lu messages?"), (unsigned long)count];
  NSString *msg = RBL(@"所选消息将被永久删除，此操作无法撤销。",
                      @"Selected messages will be permanently deleted. This cannot be undone.");
  __weak typeof(self) weakSelf = self;
  [RBMessageConfirmSheet presentFrom:RBTopController()
                               title:title
                                body:msg
                        confirmLabel:RBL(@"删除", @"Delete")
                              danger:YES
                        singleButton:NO
                           onConfirm:^{
    [weakSelf executeDelete];
  }];
}

- (void)executeDelete {
  NSDictionary *body = RBMessageDeleteRequestBody(self.agentId, self.selectedIds.allObjects);
  if (!body) return;
  self.deleting = YES;
  [self updateBottomBar];
  __weak typeof(self) weakSelf = self;
  RBHostRequest(@"POST", @"/local/messages/delete", body, 30.0, ^(NSInteger status, id json, NSError *error) {
    __strong typeof(weakSelf) strongSelf = weakSelf;
    if (!strongSelf) return;
    if (error || status < 200 || status >= 300) {
      strongSelf.deleting = NO;
      [strongSelf updateBottomBar];
      RBShowMessageErrorSheet(RBL(@"删除失败", @"Delete failed"), RBHostErrorMessage(json, error, status));
      return;
    }
    [strongSelf exit];
    if (RBActiveInlineManager == strongSelf) RBActiveInlineManager = nil;
  });
}

@end

#pragma mark - Native Sheet Card Injection

@interface RBSheetAttachment : NSObject
@property(nonatomic, weak) UIWindow *sheetWindow;
@property(nonatomic, weak) UIScrollView *scrollView;
@property(nonatomic, weak) UIView *actionsCard;
@property(nonatomic, weak) UIView *reportCard;
@property(nonatomic, strong) UIView *injectedCard;
@property(nonatomic, copy) NSString *agentId;
@property(nonatomic, copy) NSString *touchedText;
@property(nonatomic, copy) NSDictionary *touchSnapshot;
@property(nonatomic, assign) UIEdgeInsets origContentInset;
@property(nonatomic, assign) CGFloat cardHeight;
@property(nonatomic, strong) CADisplayLink *displayLink;
- (void)detach;
@end

static void RBScanSheetTree(UIView *v, NSMutableDictionary *state, int depth, int *visited) {
  if (!v || depth > 18 || *visited >= 260 || v.hidden || v.alpha <= 0.01) return;
  if ([v.accessibilityIdentifier isEqualToString:@"rb_msg_delete_sheet_card"] ||
      [v.accessibilityIdentifier isEqualToString:@"rb_msg_inline_root"] ||
      [v.accessibilityIdentifier isEqualToString:@"rb_msg_confirm_sheet"]) {
    state[@"isOurs"] = @YES;
    return;
  }
  (*visited)++;
  if ([v isKindOfClass:UIScrollView.class] && !state[@"scrollView"]) {
    state[@"scrollView"] = v;
  }
  NSString *s = RBExtractLabelOrText(v);
  if (s.length) {
    NSString *low = [s lowercaseString];
    if ([low isEqualToString:@"reply"] || [s isEqualToString:@"回复"] || [s isEqualToString:@"回覆"]) {
      state[@"hasReply"] = @YES;
    } else if ([low isEqualToString:@"copy"] || [s isEqualToString:@"复制"] || [s isEqualToString:@"複製"]) {
      state[@"hasCopy"] = @YES;
      if (!state[@"copyView"]) state[@"copyView"] = v;
    } else if ([low isEqualToString:@"select text"] || [s isEqualToString:@"选择文本"] || [s isEqualToString:@"選擇文字"]) {
      state[@"hasSelectText"] = @YES;
      if (!state[@"copyView"]) state[@"copyView"] = v;
    } else if ([low isEqualToString:@"mark as unread"] || [low isEqualToString:@"mark unread"] ||
               [s isEqualToString:@"标为未读"] || [s isEqualToString:@"標為未讀"]) {
      state[@"hasMarkUnread"] = @YES;
    } else if ([low isEqualToString:@"report"] || [s isEqualToString:@"举报"] || [s isEqualToString:@"檢舉"]) {
      if (!state[@"reportView"]) state[@"reportView"] = v;
    }
  }
  for (UIView *sub in v.subviews) {
    RBScanSheetTree(sub, state, depth + 1, visited);
    if ([state[@"isOurs"] boolValue]) return;
  }
}

static UIView *RBDirectChildOfContentContaining(UIScrollView *scroll, UIView *descendant) {
  UIView *content = scroll.subviews.firstObject;
  if (!content || !descendant) return nil;
  UIView *cur = descendant;
  while (cur && cur.superview) {
    if (cur.superview == content) return cur;
    cur = cur.superview;
  }
  return nil;
}

static BOOL RBFindUpstreamSheet(UIWindow **outWindow,
                                UIScrollView **outScroll,
                                UIView **outCopyCard,
                                UIView **outReportCard) {
  for (UIScene *s in UIApplication.sharedApplication.connectedScenes) {
    if (![s isKindOfClass:UIWindowScene.class]) continue;
    NSArray<UIWindow *> *wins = ((UIWindowScene *)s).windows;
    for (NSInteger i = (NSInteger)wins.count - 1; i >= 0; i--) {
      UIWindow *w = wins[(NSUInteger)i];
      if (w.hidden || w.alpha <= 0.01) continue;
      NSMutableDictionary *state = [NSMutableDictionary dictionary];
      int visited = 0;
      RBScanSheetTree(w, state, 0, &visited);
      if ([state[@"isOurs"] boolValue]) continue;
      BOOL match = ([state[@"hasReply"] boolValue] && [state[@"hasCopy"] boolValue]) ||
                   ([state[@"hasCopy"] boolValue] && [state[@"hasSelectText"] boolValue]) ||
                   ([state[@"hasReply"] boolValue] && [state[@"hasMarkUnread"] boolValue]);
      if (match && state[@"scrollView"]) {
        UIScrollView *sv = state[@"scrollView"];
        if (outWindow) *outWindow = w;
        if (outScroll) *outScroll = sv;
        if (outCopyCard) *outCopyCard = RBDirectChildOfContentContaining(sv, state[@"copyView"]);
        if (outReportCard) *outReportCard = RBDirectChildOfContentContaining(sv, state[@"reportView"]);
        return YES;
      }
    }
  }
  return NO;
}

static void RBDismissUpstreamSheetThen(UIWindow *sheetWin, void (^afterDismiss)(void)) {
  if (sheetWin) {
    UIViewController *top = sheetWin.rootViewController;
    while (top.presentedViewController) top = top.presentedViewController;
    if (top && top != sheetWin.rootViewController) {
      [top dismissViewControllerAnimated:YES completion:afterDismiss];
      return;
    }
    [sheetWin endEditing:YES];
  }
  if (afterDismiss) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.18 * NSEC_PER_SEC)), dispatch_get_main_queue(), afterDismiss);
  }
}

static void RBStartSingleDelete(NSString *agentId, NSString *touchedText, NSDictionary *snapshot) {
  UIViewController *top = RBTopController();
  if (!top) return;
  RBHostRequest(@"POST", @"/local/messages/list", @{ @"agentId": agentId, @"limit": @200 }, 20.0, ^(NSInteger status, id json, NSError *error) {
    if (error || status < 200 || status >= 300) {
      RBShowMessageErrorSheet(RBL(@"加载失败", @"Failed to load messages"), RBHostErrorMessage(json, error, status));
      return;
    }
    NSArray<NSDictionary *> *msgs = RBMessageDeleteParseList(json);
    BOOL hasMedia = [snapshot[@"hasMedia"] boolValue];
    NSDictionary *matched = RBMessageDeleteResolveTouchedEntry(
      msgs,
      touchedText,
      hasMedia,
      RBMessageDeleteSafeStr(snapshot[@"roleHint"]),
      RBMessageDeleteSafeStr(snapshot[@"aboveText"]),
      RBMessageDeleteSafeStr(snapshot[@"belowText"])
    );
    if (!matched) {
      // Never silently redirect a direct single-delete tap into multi-select mode.
      RBShowMessageErrorSheet(
        RBL(@"未定位到该消息", @"Couldn't locate message"),
        RBL(@"未能匹配到对应的历史消息，请稍后重试或使用「多选」。", @"Could not match that message in history yet. Please try again or use Multi-select.")
      );
      return;
    }
    NSString *msgId = matched[@"id"];
    NSString *preview = RBMessageDeleteSafeStr(matched[@"text"]);
    if (!preview.length && hasMedia) preview = RBL(@"[图片/多媒体]", @"[Media]");
    NSString *clipped = preview.length > 140 ? [[preview substringToIndex:139] stringByAppendingString:@"…"] : preview;
    [RBMessageConfirmSheet presentFrom:RBTopController()
                                 title:RBL(@"删除这条消息？", @"Delete this message?")
                                 quote:clipped
                                  body:RBL(@"删除后将无法恢复。", @"Deleted messages cannot be recovered.")
                          confirmLabel:RBL(@"删除", @"Delete")
                                danger:YES
                          singleButton:NO
                             onConfirm:^{
      NSDictionary *req = RBMessageDeleteRequestBody(agentId, @[msgId]);
      if (!req) return;
      RBHostRequest(@"POST", @"/local/messages/delete", req, 30.0, ^(NSInteger dStatus, id dJson, NSError *dErr) {
        if (dErr || dStatus < 200 || dStatus >= 300) {
          RBShowMessageErrorSheet(RBL(@"删除失败", @"Delete failed"), RBHostErrorMessage(dJson, dErr, dStatus));
        }
      });
    }];
  });
}

static void RBStartMultiSelect(NSString *agentId, NSString *touchedText, NSDictionary *snapshot) {
  UIViewController *top = RBTopController();
  if (!top) return;
  RBHostRequest(@"POST", @"/local/messages/list", @{ @"agentId": agentId, @"limit": @200 }, 20.0, ^(NSInteger status, id json, NSError *error) {
    if (error || status < 200 || status >= 300) {
      RBShowMessageErrorSheet(RBL(@"加载失败", @"Failed to load messages"), RBHostErrorMessage(json, error, status));
      return;
    }
    NSArray<NSDictionary *> *msgs = RBMessageDeleteParseList(json);
    NSDictionary *matched = RBMessageDeleteResolveTouchedEntry(
      msgs,
      touchedText,
      [snapshot[@"hasMedia"] boolValue],
      RBMessageDeleteSafeStr(snapshot[@"roleHint"]),
      RBMessageDeleteSafeStr(snapshot[@"aboveText"]),
      RBMessageDeleteSafeStr(snapshot[@"belowText"])
    );
    if (RBActiveInlineManager) {
      [RBActiveInlineManager exit];
      RBActiveInlineManager = nil;
    }
    RBInlineMultiSelectManager *mgr = [[RBInlineMultiSelectManager alloc] initWithAgentId:agentId
                                                                                 messages:msgs
                                                                              preselectId:matched[@"id"]];
    if ([mgr enter]) RBActiveInlineManager = mgr;
  });
}

@implementation RBSheetAttachment

- (UIButton *)makeRowButton:(NSString *)aid
                  glyphKind:(RBMessageDeleteGlyphKind)glyphKind
                      title:(NSString *)title
                       tint:(UIColor *)tint
                     target:(SEL)sel {
  UIButton *btn = [UIButton buttonWithType:UIButtonTypeSystem];
  btn.translatesAutoresizingMaskIntoConstraints = NO;
  btn.accessibilityIdentifier = aid;
  btn.contentHorizontalAlignment = UIControlContentHorizontalAlignmentLeading;
  [btn setImage:RBMessageDeleteIconImage(glyphKind, 18.5)
       forState:UIControlStateNormal];
  [btn setTitle:[NSString stringWithFormat:@"   %@", title] forState:UIControlStateNormal];
  btn.tintColor = tint;
  [btn setTitleColor:tint forState:UIControlStateNormal];
  btn.titleLabel.font = RBThemeFont(16, UIFontWeightRegular);
  btn.contentEdgeInsets = UIEdgeInsetsMake(0, 20, 0, 20);
  [btn addTarget:self action:sel forControlEvents:UIControlEventTouchUpInside];
  return btn;
}

- (void)attach {
  UIScrollView *sv = self.scrollView;
  if (!sv) return;

  UIView *card = RBThemeCard(16);
  card.accessibilityIdentifier = @"rb_msg_delete_sheet_card";
  card.backgroundColor = self.actionsCard.backgroundColor ?: RBThemeSecondaryFill();
  card.layer.borderWidth = 0;

  UIButton *multiBtn = [self makeRowButton:@"rb_msg_delete_multi"
                                 glyphKind:RBMessageDeleteGlyphListChecks
                                     title:RBL(@"多选", @"Select")
                                      tint:RBThemeTextPrimary()
                                    target:@selector(multiTapped)];
  UIView *div = [UIView new];
  div.translatesAutoresizingMaskIntoConstraints = NO;
  div.backgroundColor = RBThemeBorder();
  UIButton *singleBtn = [self makeRowButton:@"rb_msg_delete_single"
                                  glyphKind:RBMessageDeleteGlyphTrash
                                      title:RBL(@"删除", @"Delete")
                                       tint:RBMessageDeleteDangerText()
                                     target:@selector(singleTapped)];

  [card addSubview:multiBtn];
  [card addSubview:div];
  [card addSubview:singleBtn];

  CGFloat rowH = 52.0;
  CGFloat divH = 1.0 / UIScreen.mainScreen.scale;
  self.cardHeight = rowH * 2 + divH;

  [NSLayoutConstraint activateConstraints:@[
    [multiBtn.topAnchor constraintEqualToAnchor:card.topAnchor],
    [multiBtn.leadingAnchor constraintEqualToAnchor:card.leadingAnchor],
    [multiBtn.trailingAnchor constraintEqualToAnchor:card.trailingAnchor],
    [multiBtn.heightAnchor constraintEqualToConstant:rowH],

    [div.topAnchor constraintEqualToAnchor:multiBtn.bottomAnchor],
    [div.leadingAnchor constraintEqualToAnchor:card.leadingAnchor constant:54],
    [div.trailingAnchor constraintEqualToAnchor:card.trailingAnchor],
    [div.heightAnchor constraintEqualToConstant:divH],

    [singleBtn.topAnchor constraintEqualToAnchor:div.bottomAnchor],
    [singleBtn.leadingAnchor constraintEqualToAnchor:card.leadingAnchor],
    [singleBtn.trailingAnchor constraintEqualToAnchor:card.trailingAnchor],
    [singleBtn.heightAnchor constraintEqualToConstant:rowH],
    [singleBtn.bottomAnchor constraintEqualToAnchor:card.bottomAnchor],
  ]];

  self.origContentInset = sv.contentInset;
  UIEdgeInsets inset = sv.contentInset;
  inset.bottom += self.cardHeight + 24.0;
  sv.contentInset = inset;

  if (self.reportCard && self.reportCard != self.actionsCard) {
    self.reportCard.transform = CGAffineTransformMakeTranslation(0, self.cardHeight + 12.0);
  }

  [sv addSubview:card];
  self.injectedCard = card;
  [self syncFrame];

  self.displayLink = [CADisplayLink displayLinkWithTarget:self selector:@selector(syncFrame)];
  [self.displayLink addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
}

- (void)syncFrame {
  UIScrollView *sv = self.scrollView;
  UIView *card = self.injectedCard;
  if (!sv || !card || !sv.window || !sv.superview) {
    [self detach];
    if (RBActiveSheetAttachment == self) RBActiveSheetAttachment = nil;
    return;
  }
  CGFloat x = 16.0;
  CGFloat w = MAX(200.0, sv.bounds.size.width - 32.0);
  CGFloat y = sv.contentSize.height + 12.0;
  if (self.actionsCard) {
    CGRect copyR = [self.actionsCard convertRect:self.actionsCard.bounds toView:sv];
    x = copyR.origin.x;
    if (copyR.size.width > 120) w = copyR.size.width;
    y = CGRectGetMaxY(copyR) + 12.0;
  }
  card.frame = CGRectMake(x, y, w, self.cardHeight);
  [card setNeedsLayout];
  [card layoutIfNeeded];
}

- (void)detach {
  [self.displayLink invalidate];
  self.displayLink = nil;
  if (self.reportCard) {
    self.reportCard.transform = CGAffineTransformIdentity;
  }
  if (self.scrollView && self.injectedCard) {
    self.scrollView.contentInset = self.origContentInset;
  }
  [self.injectedCard removeFromSuperview];
  self.injectedCard = nil;
}

- (void)multiTapped {
  NSString *aid = self.agentId;
  NSString *txt = self.touchedText;
  NSDictionary *snap = self.touchSnapshot;
  UIWindow *win = self.sheetWindow;
  RBSuppressAttachUntil = NSDate.date.timeIntervalSince1970 + 0.8;
  [self detach];
  if (RBActiveSheetAttachment == self) RBActiveSheetAttachment = nil;
  RBDismissUpstreamSheetThen(win, ^{
    RBStartMultiSelect(aid, txt, snap);
  });
}

- (void)singleTapped {
  NSString *aid = self.agentId;
  NSString *txt = self.touchedText;
  NSDictionary *snap = self.touchSnapshot;
  UIWindow *win = self.sheetWindow;
  RBSuppressAttachUntil = NSDate.date.timeIntervalSince1970 + 0.8;
  [self detach];
  if (RBActiveSheetAttachment == self) RBActiveSheetAttachment = nil;
  RBDismissUpstreamSheetThen(win, ^{
    RBStartSingleDelete(aid, txt, snap);
  });
}

@end

static void RBPollUpstreamSheet(void) {
  if (RBActiveInlineManager) {
    if (RBActiveSheetAttachment) {
      [RBActiveSheetAttachment detach];
      RBActiveSheetAttachment = nil;
    }
    return;
  }
  if (NSDate.date.timeIntervalSince1970 < RBSuppressAttachUntil) {
    return;
  }
  UIWindow *sheetWin = nil;
  UIScrollView *sv = nil;
  UIView *copyCard = nil;
  UIView *reportCard = nil;
  BOOL visible = RBFindUpstreamSheet(&sheetWin, &sv, &copyCard, &reportCard);
  if (!visible || !sheetWin || !sv) {
    if (RBActiveSheetAttachment) {
      [RBActiveSheetAttachment detach];
      RBActiveSheetAttachment = nil;
    }
    return;
  }
  if (RBActiveSheetAttachment && RBActiveSheetAttachment.scrollView == sv) {
    return;
  }
  [RBActiveSheetAttachment detach];
  RBActiveSheetAttachment = nil;

  NSString *agentId = RBCurrentActiveChatAgentId();
  if (!agentId.length) return;
  NSTimeInterval age = NSDate.date.timeIntervalSince1970 - RBLastTouchTimestamp;
  NSString *touched = (age <= 12.0) ? RBLastTouchedText : @"";
  NSDictionary *snap = (age <= 12.0) ? RBLastTouchSnapshot : nil;

  RBSheetAttachment *att = [RBSheetAttachment new];
  att.sheetWindow = sheetWin;
  att.scrollView = sv;
  att.actionsCard = copyCard;
  att.reportCard = reportCard;
  att.agentId = agentId;
  att.touchedText = touched;
  att.touchSnapshot = snap;
  [att attach];
  RBActiveSheetAttachment = att;
}

void RBInstallMessageDelete(void) {
  dispatch_async(dispatch_get_main_queue(), ^{
    if (RBSheetPollTimer) return;
    RBSheetPollTimer = [NSTimer scheduledTimerWithTimeInterval:0.12
                                                       repeats:YES
                                                         block:^(__unused NSTimer *t) {
      RBPollUpstreamSheet();
    }];
  });
}

#else

void RBInstallMessageDelete(void) {}
void RBMessageDeleteNoteTouch(id touches, id event) { (void)touches; (void)event; }

#endif
