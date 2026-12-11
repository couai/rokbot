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

#import <UIKit/UIKit.h>
#import "RBHostAPI.h"
#import "RBLibrary.h"
#import "RBLocalize.h"
#import "RBTheme.h"

static NSString *RBLastTouchedText = @"";
static NSTimeInterval RBLastTouchTimestamp = 0.0;
static __weak UIView *RBActiveDockView = nil;
static BOOL RBMenuWasVisible = NO;
static BOOL RBSuppressReopenUntilHide = NO;
static NSTimer *RBSheetPollTimer = nil;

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

void RBMessageDeleteNoteTouch(id touchesObj, id eventObj) {
  if (![touchesObj isKindOfClass:NSSet.class]) return;
  UITouch *touch = [((NSSet *)touchesObj) anyObject];
  if (![touch isKindOfClass:UITouch.class] || touch.phase != UITouchPhaseBegan) return;
  UIView *hit = touch.view;
  if (!hit || !hit.window) return;
  if (RBActiveDockView && [hit isDescendantOfView:RBActiveDockView]) return;

  UIView *cursor = hit;
  NSMutableArray<NSString *> *found = [NSMutableArray array];
  for (int up = 0; up < 5 && cursor; up++) {
    int visited = 0;
    RBCollectVisibleStrings(cursor, found, 0, &visited);
    if (found.count > 0 && cursor.bounds.size.height < 420) {
      break;
    }
    cursor = cursor.superview;
  }
  NSString *best = @"";
  for (NSString *cand in found) {
    if (cand.length > best.length) best = cand;
  }
  if (best.length) {
    RBLastTouchedText = best;
    RBLastTouchTimestamp = NSDate.date.timeIntervalSince1970;
  }
}

static void RBScanSheetTree(UIView *v, NSMutableDictionary *state, int depth, int *visited) {
  if (!v || depth > 14 || *visited >= 180 || v.hidden || v.alpha <= 0.01) return;
  if (v == RBActiveDockView || [v.accessibilityIdentifier isEqualToString:@"rb_msg_delete_dock"]) {
    state[@"isOurs"] = @YES;
    return;
  }
  (*visited)++;
  NSString *s = RBExtractLabelOrText(v);
  if (s.length) {
    NSString *low = [s lowercaseString];
    CGRect winRect = [v convertRect:v.bounds toView:v.window];
    if ([low isEqualToString:@"reply"] || [s isEqualToString:@"回复"] || [s isEqualToString:@"回覆"]) {
      state[@"hasReply"] = @YES;
      CGFloat cur = [state[@"minActionY"] doubleValue];
      if (winRect.origin.y > 40 && winRect.origin.y < cur) state[@"minActionY"] = @(winRect.origin.y);
    } else if ([low isEqualToString:@"copy"] || [s isEqualToString:@"复制"] || [s isEqualToString:@"複製"]) {
      state[@"hasCopy"] = @YES;
      CGFloat cur = [state[@"minActionY"] doubleValue];
      if (winRect.origin.y > 40 && winRect.origin.y < cur) state[@"minActionY"] = @(winRect.origin.y);
    } else if ([low isEqualToString:@"select text"] || [s isEqualToString:@"选择文本"] || [s isEqualToString:@"選擇文字"]) {
      state[@"hasSelectText"] = @YES;
    } else if ([low isEqualToString:@"mark as unread"] || [low isEqualToString:@"mark unread"] ||
               [s isEqualToString:@"标为未读"] || [s isEqualToString:@"標為未讀"]) {
      state[@"hasMarkUnread"] = @YES;
    }
  }
  for (UIView *sub in v.subviews) {
    RBScanSheetTree(sub, state, depth + 1, visited);
    if ([state[@"isOurs"] boolValue]) return;
  }
}

static BOOL RBFindUpstreamSheet(UIWindow **outWindow, CGFloat *outTopY) {
  for (UIScene *s in UIApplication.sharedApplication.connectedScenes) {
    if (![s isKindOfClass:UIWindowScene.class]) continue;
    NSArray<UIWindow *> *wins = ((UIWindowScene *)s).windows;
    for (NSInteger i = (NSInteger)wins.count - 1; i >= 0; i--) {
      UIWindow *w = wins[(NSUInteger)i];
      if (w.hidden || w.alpha <= 0.01) continue;
      NSMutableDictionary *state = [@{ @"minActionY": @(w.bounds.size.height) } mutableCopy];
      int visited = 0;
      RBScanSheetTree(w, state, 0, &visited);
      if ([state[@"isOurs"] boolValue]) continue;
      BOOL match = ([state[@"hasReply"] boolValue] && [state[@"hasCopy"] boolValue]) ||
                   ([state[@"hasCopy"] boolValue] && [state[@"hasSelectText"] boolValue]) ||
                   ([state[@"hasReply"] boolValue] && [state[@"hasMarkUnread"] boolValue]);
      if (match) {
        if (outWindow) *outWindow = w;
        if (outTopY) {
          CGFloat minActionY = [state[@"minActionY"] doubleValue];
          CGFloat estTop = (minActionY < w.bounds.size.height - 20 && minActionY > 120)
              ? MAX(96.0, minActionY - 120.0)
              : w.bounds.size.height * 0.45;
          *outTopY = estTop;
        }
        return YES;
      }
    }
  }
  return NO;
}

static void RBDismissUpstreamSheet(void) {
  UIWindow *sheetWin = nil;
  CGFloat topY = 0;
  if (!RBFindUpstreamSheet(&sheetWin, &topY) || !sheetWin) return;
  UIViewController *top = sheetWin.rootViewController;
  while (top.presentedViewController) top = top.presentedViewController;
  if (top && top != sheetWin.rootViewController) {
    [top dismissViewControllerAnimated:YES completion:nil];
    return;
  }
  [sheetWin endEditing:YES];
}

static NSString *RBFormatShortTime(double timestampMs) {
  if (timestampMs <= 0) return @"";
  NSDate *d = [NSDate dateWithTimeIntervalSince1970:timestampMs / 1000.0];
  NSDateFormatter *fmt = [NSDateFormatter new];
  fmt.dateStyle = NSDateFormatterNoStyle;
  fmt.timeStyle = NSDateFormatterShortStyle;
  return [fmt stringFromDate:d] ?: @"";
}

@interface RBMessageMultiDeleteController : UIViewController <UITableViewDataSource, UITableViewDelegate>
@property(nonatomic, copy) NSString *agentId;
@property(nonatomic, copy) NSArray<NSDictionary *> *messages;
@property(nonatomic, strong) NSMutableSet<NSString *> *selectedIds;
@property(nonatomic, strong) UITableView *tableView;
@property(nonatomic, strong) UIButton *deleteButton;
@property(nonatomic, strong) UILabel *countLabel;
@property(nonatomic, strong) UIBarButtonItem *selectAllItem;
@property(nonatomic, assign) BOOL deleting;
@end

@implementation RBMessageMultiDeleteController

- (instancetype)initWithAgentId:(NSString *)agentId
                       messages:(NSArray<NSDictionary *> *)messages
                   preselectId:(NSString *)preselectId {
  self = [super init];
  if (self) {
    _agentId = [agentId copy];
    _messages = [messages copy];
    _selectedIds = [NSMutableSet set];
    if (preselectId.length) [_selectedIds addObject:preselectId];
  }
  return self;
}

- (void)viewDidLoad {
  [super viewDidLoad];
  self.view.backgroundColor = RBThemeChrome();
  self.title = RBL(@"选择消息", @"Select messages");

  UIBarButtonItem *cancel = [[UIBarButtonItem alloc] initWithTitle:RBL(@"取消", @"Cancel")
                                                             style:UIBarButtonItemStylePlain
                                                            target:self
                                                            action:@selector(closeTapped)];
  self.selectAllItem = [[UIBarButtonItem alloc] initWithTitle:RBL(@"全选", @"Select all")
                                                        style:UIBarButtonItemStylePlain
                                                       target:self
                                                       action:@selector(toggleSelectAll)];
  self.navigationItem.leftBarButtonItem = cancel;
  self.navigationItem.rightBarButtonItem = self.selectAllItem;

  UITableView *tv = [[UITableView alloc] initWithFrame:CGRectZero style:UITableViewStyleInsetGrouped];
  tv.translatesAutoresizingMaskIntoConstraints = NO;
  tv.backgroundColor = RBThemeChrome();
  tv.separatorColor = RBThemeBorder();
  tv.dataSource = self;
  tv.delegate = self;
  tv.rowHeight = UITableViewAutomaticDimension;
  tv.estimatedRowHeight = 76;
  self.tableView = tv;
  [self.view addSubview:tv];

  UIView *footer = [UIView new];
  footer.translatesAutoresizingMaskIntoConstraints = NO;
  footer.backgroundColor = RBThemeElevated();
  [self.view addSubview:footer];

  UIView *topLine = [UIView new];
  topLine.translatesAutoresizingMaskIntoConstraints = NO;
  topLine.backgroundColor = RBThemeBorder();
  [footer addSubview:topLine];

  UILabel *cnt = [UILabel new];
  cnt.translatesAutoresizingMaskIntoConstraints = NO;
  cnt.font = RBThemeFont(14, UIFontWeightMedium);
  cnt.textColor = RBThemeTextSecondary();
  self.countLabel = cnt;
  [footer addSubview:cnt];

  UIButton *del = [UIButton buttonWithType:UIButtonTypeSystem];
  del.translatesAutoresizingMaskIntoConstraints = NO;
  del.titleLabel.font = RBThemeFont(14, UIFontWeightSemibold);
  del.layer.cornerRadius = 18;
  del.contentEdgeInsets = UIEdgeInsetsMake(9, 18, 9, 18);
  [del setTitleColor:UIColor.whiteColor forState:UIControlStateNormal];
  [del addTarget:self action:@selector(deleteTapped) forControlEvents:UIControlEventTouchUpInside];
  self.deleteButton = del;
  [footer addSubview:del];

  [NSLayoutConstraint activateConstraints:@[
    [tv.topAnchor constraintEqualToAnchor:self.view.topAnchor],
    [tv.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
    [tv.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
    [tv.bottomAnchor constraintEqualToAnchor:footer.topAnchor],

    [footer.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
    [footer.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
    [footer.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],

    [topLine.topAnchor constraintEqualToAnchor:footer.topAnchor],
    [topLine.leadingAnchor constraintEqualToAnchor:footer.leadingAnchor],
    [topLine.trailingAnchor constraintEqualToAnchor:footer.trailingAnchor],
    [topLine.heightAnchor constraintEqualToConstant:1.0 / UIScreen.mainScreen.scale],

    [cnt.leadingAnchor constraintEqualToAnchor:footer.leadingAnchor constant:20],
    [cnt.centerYAnchor constraintEqualToAnchor:del.centerYAnchor],

    [del.topAnchor constraintEqualToAnchor:footer.topAnchor constant:12],
    [del.trailingAnchor constraintEqualToAnchor:footer.trailingAnchor constant:-20],
    [del.bottomAnchor constraintEqualToAnchor:footer.safeAreaLayoutGuide.bottomAnchor constant:-12],
  ]];

  [self updateFooter];
}

- (void)updateFooter {
  NSUInteger n = self.selectedIds.count;
  self.countLabel.text = [NSString stringWithFormat:RBL(@"已选 %lu 条", @"%lu selected"), (unsigned long)n];
  NSString *btnTitle = [NSString stringWithFormat:RBL(@"删除 (%lu)", @"Delete (%lu)"), (unsigned long)n];
  [self.deleteButton setTitle:btnTitle forState:UIControlStateNormal];
  BOOL canDelete = (n > 0 && !self.deleting);
  self.deleteButton.enabled = canDelete;
  self.deleteButton.backgroundColor = canDelete ? RBThemeDanger() : RBThemeSecondaryFill();
  [self.deleteButton setTitleColor:(canDelete ? UIColor.whiteColor : RBThemeTextMuted()) forState:UIControlStateNormal];

  BOOL allSelected = (self.messages.count > 0 && n == self.messages.count);
  self.selectAllItem.title = allSelected ? RBL(@"取消全选", @"Clear") : RBL(@"全选", @"Select all");
}

- (void)closeTapped {
  if (!self.deleting) [self dismissViewControllerAnimated:YES completion:nil];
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
  [self.tableView reloadData];
  [self updateFooter];
}

- (void)deleteTapped {
  if (self.deleting || !self.selectedIds.count) return;
  NSUInteger count = self.selectedIds.count;
  NSString *msg = [NSString stringWithFormat:RBL(@"确认从对话历史中永久删除这 %lu 条消息吗？", @"Permanently delete %lu selected messages from this Bot's history?"),
                   (unsigned long)count];
  UIAlertController *alert = [UIAlertController alertControllerWithTitle:RBL(@"删除选中消息？", @"Delete selected messages?")
                                                                 message:msg
                                                          preferredStyle:UIAlertControllerStyleAlert];
  [alert addAction:[UIAlertAction actionWithTitle:RBL(@"取消", @"Cancel") style:UIAlertActionStyleCancel handler:nil]];
  __weak typeof(self) weakSelf = self;
  [alert addAction:[UIAlertAction actionWithTitle:RBL(@"删除", @"Delete") style:UIAlertActionStyleDestructive handler:^(__unused UIAlertAction *act) {
    [weakSelf executeDelete];
  }]];
  [self presentViewController:alert animated:YES completion:nil];
}

- (void)executeDelete {
  NSDictionary *body = RBMessageDeleteRequestBody(self.agentId, self.selectedIds.allObjects);
  if (!body) return;
  self.deleting = YES;
  [self updateFooter];
  __weak typeof(self) weakSelf = self;
  RBHostRequest(@"POST", @"/local/messages/delete", body, 30.0, ^(NSInteger status, id json, NSError *error) {
    __strong typeof(weakSelf) strongSelf = weakSelf;
    if (!strongSelf) return;
    if (error || status < 200 || status >= 300) {
      strongSelf.deleting = NO;
      [strongSelf updateFooter];
      UIAlertController *errAlert = [UIAlertController alertControllerWithTitle:RBL(@"删除失败", @"Delete failed")
                                                                        message:RBHostErrorMessage(json, error, status)
                                                                 preferredStyle:UIAlertControllerStyleAlert];
      [errAlert addAction:[UIAlertAction actionWithTitle:RBL(@"好", @"OK") style:UIAlertActionStyleDefault handler:nil]];
      [strongSelf presentViewController:errAlert animated:YES completion:nil];
      return;
    }
    [strongSelf dismissViewControllerAnimated:YES completion:nil];
  });
}

- (NSInteger)tableView:(UITableView *)tableView numberOfRowsInSection:(NSInteger)section {
  return (NSInteger)self.messages.count;
}

- (UITableViewCell *)tableView:(UITableView *)tableView cellForRowAtIndexPath:(NSIndexPath *)indexPath {
  UITableViewCell *cell = [tableView dequeueReusableCellWithIdentifier:@"rb_msg_row"];
  if (!cell) {
    cell = [[UITableViewCell alloc] initWithStyle:UITableViewCellStyleSubtitle reuseIdentifier:@"rb_msg_row"];
    cell.selectionStyle = UITableViewCellSelectionStyleNone;
    cell.textLabel.font = RBThemeFont(13, UIFontWeightSemibold);
    cell.detailTextLabel.font = RBThemeFont(15, UIFontWeightRegular);
    cell.detailTextLabel.numberOfLines = 3;
  }
  NSDictionary *m = self.messages[(NSUInteger)indexPath.row];
  NSString *mid = RBMessageDeleteSafeStr(m[@"id"]);
  BOOL checked = [self.selectedIds containsObject:mid];

  NSString *role = [m[@"role"] isEqualToString:@"user"] ? RBL(@"我", @"You")
      : (RBMessageDeleteSafeStr(m[@"senderName"]).length ? RBMessageDeleteSafeStr(m[@"senderName"]) : @"Bot");
  NSString *tm = RBFormatShortTime([m[@"timestampMs"] doubleValue]);
  cell.textLabel.text = tm.length ? [NSString stringWithFormat:@"%@ · %@", role, tm] : role;
  cell.textLabel.textColor = [m[@"role"] isEqualToString:@"user"] ? RBThemeAccent() : RBThemeTextSecondary();
  NSString *preview = RBMessageDeleteSafeStr(m[@"text"]);
  cell.detailTextLabel.text = preview.length ? preview : RBL(@"[非文本消息]", @"[Non-text message]");
  cell.detailTextLabel.textColor = RBThemeTextPrimary();

  cell.backgroundColor = checked ? [RBThemeDanger() colorWithAlphaComponent:0.08] : RBThemeElevated();
  UIImage *icon = checked
      ? [RBGlyphImage(RBGlyphCheck, 20, 2.2) imageWithRenderingMode:UIImageRenderingModeAlwaysTemplate]
      : nil;
  if (icon) {
    UIImageView *iv = [[UIImageView alloc] initWithImage:icon];
    iv.tintColor = RBThemeDanger();
    cell.accessoryView = iv;
  } else {
    cell.accessoryView = nil;
  }
  return cell;
}

- (void)tableView:(UITableView *)tableView didSelectRowAtIndexPath:(NSIndexPath *)indexPath {
  if (self.deleting) return;
  NSDictionary *m = self.messages[(NSUInteger)indexPath.row];
  NSString *mid = RBMessageDeleteSafeStr(m[@"id"]);
  if (!mid.length) return;
  if ([self.selectedIds containsObject:mid]) [self.selectedIds removeObject:mid];
  else [self.selectedIds addObject:mid];
  [tableView reloadRowsAtIndexPaths:@[indexPath] withRowAnimation:UITableViewRowAnimationNone];
  [self updateFooter];
}

@end

@interface RBMessageDockView : UIView
@end

@implementation RBMessageDockView
@end

static void RBHideDock(void) {
  UIView *dock = RBActiveDockView;
  if (dock) {
    [dock removeFromSuperview];
    RBActiveDockView = nil;
  }
}

static void RBStartSingleDelete(NSString *agentId, NSString *touchedText) {
  UIViewController *top = RBTopController();
  if (!top) return;
  RBHostRequest(@"POST", @"/local/messages/list", @{ @"agentId": agentId, @"limit": @200 }, 20.0, ^(NSInteger status, id json, NSError *error) {
    if (error || status < 200 || status >= 300) {
      UIAlertController *err = [UIAlertController alertControllerWithTitle:RBL(@"加载失败", @"Failed to load messages")
                                                                   message:RBHostErrorMessage(json, error, status)
                                                            preferredStyle:UIAlertControllerStyleAlert];
      [err addAction:[UIAlertAction actionWithTitle:RBL(@"好", @"OK") style:UIAlertActionStyleDefault handler:nil]];
      [RBTopController() presentViewController:err animated:YES completion:nil];
      return;
    }
    NSArray<NSDictionary *> *msgs = RBMessageDeleteParseList(json);
    NSDictionary *matched = RBMessageDeleteMatchEntry(msgs, touchedText, nil);
    if (!matched) {
      UIViewController *curTop = RBTopController();
      RBMessageMultiDeleteController *vc = [[RBMessageMultiDeleteController alloc] initWithAgentId:agentId messages:msgs preselectId:nil];
      [curTop presentViewController:[[UINavigationController alloc] initWithRootViewController:vc] animated:YES completion:nil];
      return;
    }
    NSString *msgId = matched[@"id"];
    NSString *preview = RBMessageDeleteSafeStr(matched[@"text"]);
    NSString *clipped = preview.length > 72 ? [[preview substringToIndex:69] stringByAppendingString:@"..."] : preview;
    NSString *body = clipped.length
        ? [NSString stringWithFormat:RBL(@"“%@”将被永久删除，无法恢复。", @"\"%@\" will be permanently deleted."), clipped]
        : RBL(@"这条消息将被永久删除，无法恢复。", @"This message will be permanently deleted.");
    UIAlertController *confirm = [UIAlertController alertControllerWithTitle:RBL(@"删除这条消息？", @"Delete this message?")
                                                                       message:body
                                                                preferredStyle:UIAlertControllerStyleAlert];
    [confirm addAction:[UIAlertAction actionWithTitle:RBL(@"取消", @"Cancel") style:UIAlertActionStyleCancel handler:nil]];
    [confirm addAction:[UIAlertAction actionWithTitle:RBL(@"删除", @"Delete") style:UIAlertActionStyleDestructive handler:^(__unused UIAlertAction *act) {
      NSDictionary *req = RBMessageDeleteRequestBody(agentId, @[msgId]);
      if (!req) return;
      RBHostRequest(@"POST", @"/local/messages/delete", req, 30.0, ^(NSInteger dStatus, id dJson, NSError *dErr) {
        if (dErr || dStatus < 200 || dStatus >= 300) {
          UIAlertController *fail = [UIAlertController alertControllerWithTitle:RBL(@"删除失败", @"Delete failed")
                                                                        message:RBHostErrorMessage(dJson, dErr, dStatus)
                                                                 preferredStyle:UIAlertControllerStyleAlert];
          [fail addAction:[UIAlertAction actionWithTitle:RBL(@"好", @"OK") style:UIAlertActionStyleDefault handler:nil]];
          [RBTopController() presentViewController:fail animated:YES completion:nil];
        }
      });
    }]];
    [RBTopController() presentViewController:confirm animated:YES completion:nil];
  });
}

static void RBStartMultiDelete(NSString *agentId, NSString *touchedText) {
  UIViewController *top = RBTopController();
  if (!top) return;
  RBHostRequest(@"POST", @"/local/messages/list", @{ @"agentId": agentId, @"limit": @200 }, 20.0, ^(NSInteger status, id json, NSError *error) {
    if (error || status < 200 || status >= 300) {
      UIAlertController *err = [UIAlertController alertControllerWithTitle:RBL(@"加载失败", @"Failed to load messages")
                                                                   message:RBHostErrorMessage(json, error, status)
                                                            preferredStyle:UIAlertControllerStyleAlert];
      [err addAction:[UIAlertAction actionWithTitle:RBL(@"好", @"OK") style:UIAlertActionStyleDefault handler:nil]];
      [RBTopController() presentViewController:err animated:YES completion:nil];
      return;
    }
    NSArray<NSDictionary *> *msgs = RBMessageDeleteParseList(json);
    NSDictionary *matched = RBMessageDeleteMatchEntry(msgs, touchedText, nil);
    RBMessageMultiDeleteController *vc = [[RBMessageMultiDeleteController alloc] initWithAgentId:agentId
                                                                                        messages:msgs
                                                                                     preselectId:matched[@"id"]];
    [RBTopController() presentViewController:[[UINavigationController alloc] initWithRootViewController:vc]
                                      animated:YES
                                    completion:nil];
  });
}

static UIButton *RBMakeDockButton(RBGlyph glyph, NSString *title, UIColor *tint, void (^handler)(void)) {
  UIButton *btn = [UIButton buttonWithType:UIButtonTypeSystem];
  [btn setImage:[RBGlyphImage(glyph, 16, 1.9) imageWithRenderingMode:UIImageRenderingModeAlwaysTemplate]
       forState:UIControlStateNormal];
  [btn setTitle:[NSString stringWithFormat:@" %@", title] forState:UIControlStateNormal];
  btn.tintColor = tint;
  [btn setTitleColor:tint forState:UIControlStateNormal];
  btn.titleLabel.font = RBThemeFont(14, UIFontWeightSemibold);
  btn.contentEdgeInsets = UIEdgeInsetsMake(10, 14, 10, 14);
  if (@available(iOS 14.0, *)) {
    [btn addAction:[UIAction actionWithHandler:^(__unused UIAction *action) { handler(); }]
        forControlEvents:UIControlEventTouchUpInside];
  }
  return btn;
}

static void RBShowDockInWindow(UIWindow *sheetWin, CGFloat sheetTopY, NSString *agentId, NSString *touchedText) {
  RBHideDock();
  UIView *card = [[RBMessageDockView alloc] init];
  card.accessibilityIdentifier = @"rb_msg_delete_dock";
  card.backgroundColor = RBThemeElevated();
  card.layer.cornerRadius = 22;
  card.layer.borderWidth = 1.0 / UIScreen.mainScreen.scale;
  card.layer.borderColor = RBThemeBorder().CGColor;
  card.layer.shadowColor = UIColor.blackColor.CGColor;
  card.layer.shadowOpacity = 0.16f;
  card.layer.shadowRadius = 12.0f;
  card.layer.shadowOffset = CGSizeMake(0, 4);

  UIButton *singleBtn = RBMakeDockButton(RBGlyphTrash, RBL(@"删除消息", @"Delete message"), RBThemeDanger(), ^{
    RBSuppressReopenUntilHide = YES;
    RBHideDock();
    RBDismissUpstreamSheet();
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.18 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
      RBStartSingleDelete(agentId, touchedText);
    });
  });

  UIView *div = [UIView new];
  div.backgroundColor = RBThemeBorder();

  UIButton *multiBtn = RBMakeDockButton(RBGlyphCheck, RBL(@"多选删除", @"Select to delete"), RBThemeTextPrimary(), ^{
    RBSuppressReopenUntilHide = YES;
    RBHideDock();
    RBDismissUpstreamSheet();
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.18 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
      RBStartMultiDelete(agentId, touchedText);
    });
  });

  singleBtn.translatesAutoresizingMaskIntoConstraints = NO;
  div.translatesAutoresizingMaskIntoConstraints = NO;
  multiBtn.translatesAutoresizingMaskIntoConstraints = NO;
  card.translatesAutoresizingMaskIntoConstraints = NO;

  [card addSubview:singleBtn];
  [card addSubview:div];
  [card addSubview:multiBtn];
  [sheetWin addSubview:card];

  CGFloat topSafe = sheetWin.safeAreaInsets.top + 12.0;
  CGFloat dockH = 44.0;
  CGFloat y = MAX(topSafe, sheetTopY - dockH - 12.0);

  [NSLayoutConstraint activateConstraints:@[
    [card.centerXAnchor constraintEqualToAnchor:sheetWin.centerXAnchor],
    [card.topAnchor constraintEqualToAnchor:sheetWin.topAnchor constant:y],
    [card.heightAnchor constraintEqualToConstant:dockH],

    [singleBtn.leadingAnchor constraintEqualToAnchor:card.leadingAnchor constant:4],
    [singleBtn.topAnchor constraintEqualToAnchor:card.topAnchor],
    [singleBtn.bottomAnchor constraintEqualToAnchor:card.bottomAnchor],

    [div.leadingAnchor constraintEqualToAnchor:singleBtn.trailingAnchor constant:2],
    [div.centerYAnchor constraintEqualToAnchor:card.centerYAnchor],
    [div.widthAnchor constraintEqualToConstant:1.0 / UIScreen.mainScreen.scale],
    [div.heightAnchor constraintEqualToConstant:20],

    [multiBtn.leadingAnchor constraintEqualToAnchor:div.trailingAnchor constant:2],
    [multiBtn.trailingAnchor constraintEqualToAnchor:card.trailingAnchor constant:-4],
    [multiBtn.topAnchor constraintEqualToAnchor:card.topAnchor],
    [multiBtn.bottomAnchor constraintEqualToAnchor:card.bottomAnchor],
  ]];

  RBActiveDockView = card;
}

static void RBPollUpstreamSheet(void) {
  UIWindow *sheetWin = nil;
  CGFloat topY = 0;
  BOOL visible = RBFindUpstreamSheet(&sheetWin, &topY);
  if (!visible || !sheetWin) {
    if (RBMenuWasVisible) {
      RBHideDock();
      RBMenuWasVisible = NO;
      RBSuppressReopenUntilHide = NO;
    }
    return;
  }
  RBMenuWasVisible = YES;
  if (RBSuppressReopenUntilHide || RBActiveDockView) return;
  NSString *agentId = RBCurrentActiveChatAgentId();
  if (!agentId.length) return;
  NSTimeInterval age = NSDate.date.timeIntervalSince1970 - RBLastTouchTimestamp;
  NSString *touched = (age <= 12.0) ? RBLastTouchedText : @"";
  RBShowDockInWindow(sheetWin, topY, agentId, touched);
}

void RBInstallMessageDelete(void) {
  dispatch_async(dispatch_get_main_queue(), ^{
    if (RBSheetPollTimer) return;
    RBSheetPollTimer = [NSTimer scheduledTimerWithTimeInterval:0.2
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
