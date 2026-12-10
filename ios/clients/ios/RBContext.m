#import "RBContext.h"
#import "RBLocalize.h"
#if TARGET_OS_IOS
#import "RBConnection.h"
#import "RBHTTP.h"
#import "RBTheme.h"
#endif

static NSString *RBCtxStr(id val) {
  if ([val isKindOfClass:NSString.class]) return val;
  if ([val isKindOfClass:NSNumber.class]) return [(NSNumber *)val stringValue];
  return @"";
}

static NSInteger RBCtxInt(id val, NSInteger fallback) {
  if ([val isKindOfClass:NSNumber.class]) return [(NSNumber *)val integerValue];
  if ([val isKindOfClass:NSString.class]) {
    NSInteger v = [(NSString *)val integerValue];
    return v != 0 ? v : fallback;
  }
  return fallback;
}

static NSDictionary *RBCtxDict(id val) {
  return [val isKindOfClass:NSDictionary.class] ? val : nil;
}

static NSArray *RBCtxArr(id val) {
  return [val isKindOfClass:NSArray.class] ? val : nil;
}

NSString *RBContextFormatTokens(NSInteger tokens) {
  if (tokens <= 0) return @"0";
  if (tokens < 1000) return [NSString stringWithFormat:@"%ld", (long)tokens];
  if (tokens < 1000000) {
    double k = (double)tokens / 1000.0;
    if (tokens >= 100000) return [NSString stringWithFormat:@"%ldK", (long)llround(k)];
    NSString *s = [NSString stringWithFormat:@"%.1f", k];
    if ([s hasSuffix:@".0"]) s = [s substringToIndex:s.length - 2];
    return [s stringByAppendingString:@"K"];
  }
  double m = (double)tokens / 1000000.0;
  NSString *s = [NSString stringWithFormat:@"%.1f", m];
  if ([s hasSuffix:@".0"]) s = [s substringToIndex:s.length - 2];
  return [s stringByAppendingString:@"M"];
}

NSString *RBContextCardSummary(NSDictionary *_Nullable snapshot, BOOL chinese) {
  NSDictionary *snap = RBCtxDict(snapshot);
  if (!snap || ([snap[@"ok"] respondsToSelector:@selector(boolValue)] && ![snap[@"ok"] boolValue])) {
    return chinese ? @"暂无记录" : @"No snapshot";
  }
  NSInteger used = MAX(0, RBCtxInt(snap[@"usedTokens"], 0));
  NSInteger win = MAX(0, RBCtxInt(snap[@"contextWindowTokens"], 0));
  NSString *usedStr = RBContextFormatTokens(used);
  NSString *winStr = win > 0 ? RBContextFormatTokens(win) : @"-";
  NSDictionary *comp = RBCtxDict(snap[@"compaction"]);
  BOOL enabled = comp && [comp[@"enabled"] respondsToSelector:@selector(boolValue)] ? [comp[@"enabled"] boolValue] : YES;
  NSInteger th = comp ? MAX(0, RBCtxInt(comp[@"thresholdTokens"], 0)) : 0;
  if (enabled && th > 0) {
    NSString *thStr = RBContextFormatTokens(th);
    return chinese
        ? [NSString stringWithFormat:@"%@ / %@ · 阈值 %@", usedStr, winStr, thStr]
        : [NSString stringWithFormat:@"%@ / %@ · limit %@", usedStr, winStr, thStr];
  }
  if (!enabled) {
    return chinese
        ? [NSString stringWithFormat:@"%@ / %@ · 自动压缩关", usedStr, winStr]
        : [NSString stringWithFormat:@"%@ / %@ · auto off", usedStr, winStr];
  }
  return [NSString stringWithFormat:@"%@ / %@ tokens", usedStr, winStr];
}

#if TARGET_OS_IOS

static UIColor *RBCtxCategoryColor(NSString *cat, BOOL fill) {
  if ([cat isEqualToString:@"system"]) {
    return fill ? [UIColor colorWithRed:0.576 green:0.200 blue:0.918 alpha:0.18]
                : [UIColor colorWithRed:0.576 green:0.200 blue:0.918 alpha:1.0];
  }
  if ([cat isEqualToString:@"tools"]) {
    return fill ? [UIColor colorWithRed:0.055 green:0.647 blue:0.914 alpha:0.18]
                : [UIColor colorWithRed:0.008 green:0.518 blue:0.780 alpha:1.0];
  }
  if ([cat isEqualToString:@"tool_results"]) {
    return fill ? [UIColor colorWithRed:0.918 green:0.345 blue:0.047 alpha:0.19]
                : [UIColor colorWithRed:0.918 green:0.345 blue:0.047 alpha:1.0];
  }
  return fill ? [UIColor colorWithRed:0.310 green:0.275 blue:0.898 alpha:0.19]
              : [UIColor colorWithRed:0.310 green:0.275 blue:0.898 alpha:1.0];
}

static NSString *RBCtxCategoryTitle(NSString *cat) {
  if ([cat isEqualToString:@"system"]) return RBL(@"系统提示词", @"System Prompt");
  if ([cat isEqualToString:@"tools"]) return RBL(@"工具", @"Tools");
  if ([cat isEqualToString:@"tool_results"]) return RBL(@"工具结果", @"Tool Results");
  if ([cat isEqualToString:@"conversation"]) return RBL(@"会话内容", @"Conversation");
  return RBL(@"全部", @"All");
}

#pragma mark - RBContextProgressView

@interface RBContextProgressView ()
@property(nonatomic, strong) UIView *trackView;
@property(nonatomic, strong) UIView *barView;
@end

@implementation RBContextProgressView

- (instancetype)initWithFrame:(CGRect)frame {
  self = [super initWithFrame:frame];
  if (self) {
    self.clipsToBounds = YES;
    _trackView = [UIView new];
    _barView = [UIView new];
    [self addSubview:_trackView];
    [self addSubview:_barView];
  }
  return self;
}

- (CGSize)intrinsicContentSize {
  return CGSizeMake(UIViewNoIntrinsicMetric, 6.0);
}

- (void)setIndeterminate:(BOOL)indeterminate {
  if (_indeterminate == indeterminate) return;
  _indeterminate = indeterminate;
  [self setNeedsLayout];
  if (indeterminate) [self startSweepIfNeeded];
  else [self.barView.layer removeAllAnimations];
}

- (void)setProgress:(CGFloat)progress {
  _progress = MAX(0.0, MIN(1.0, progress));
  _indeterminate = NO;
  [self.barView.layer removeAllAnimations];
  [self setNeedsLayout];
}

- (void)didMoveToWindow {
  [super didMoveToWindow];
  if (self.window && self.indeterminate) [self startSweepIfNeeded];
  else if (!self.window) [self.barView.layer removeAllAnimations];
}

- (void)layoutSubviews {
  [super layoutSubviews];
  CGRect b = self.bounds;
  CGFloat r = b.size.height * 0.5;
  self.trackView.frame = b;
  self.trackView.layer.cornerRadius = r;
  self.trackView.backgroundColor = self.trackColor ?: RBThemeSecondaryFill();
  self.barView.backgroundColor = self.fillColor ?: RBThemeAccent();
  self.barView.layer.cornerRadius = r;

  if (!self.indeterminate) {
    CGFloat w = b.size.width * self.progress;
    if (self.progress > 0.0) w = MAX(b.size.height, w);
    self.barView.frame = CGRectMake(0, 0, MIN(b.size.width, w), b.size.height);
  } else {
    CGFloat segW = MAX(b.size.height * 2.0, b.size.width * 0.34);
    self.barView.frame = CGRectMake(-segW, 0, segW, b.size.height);
    [self startSweepIfNeeded];
  }
}

- (void)startSweepIfNeeded {
  if (!self.indeterminate || self.hidden || !self.window || CGRectGetWidth(self.bounds) <= 0.0) return;
  if ([self.barView.layer animationForKey:@"rb.sweep"]) return;
  CGFloat w = CGRectGetWidth(self.bounds);
  CGFloat segW = MAX(CGRectGetHeight(self.bounds) * 2.0, w * 0.34);
  CABasicAnimation *anim = [CABasicAnimation animationWithKeyPath:@"position.x"];
  anim.fromValue = @(-segW * 0.5);
  anim.toValue = @(w + segW * 0.5);
  anim.duration = 1.1;
  anim.repeatCount = HUGE_VALF;
  anim.removedOnCompletion = NO;
  [self.barView.layer addAnimation:anim forKey:@"rb.sweep"];
}

@end

#pragma mark - RBContextSheetController

@interface RBContextSheetController ()
@property(nonatomic, copy) NSString *sheetTitle;
@property(nonatomic, copy, nullable) NSString *sheetMeta;
@property(nonatomic, copy) NSString *sheetBody;
@property(nonatomic, copy, nullable) NSString *confirmTitle;
@property(nonatomic, assign) BOOL confirmDanger;
@property(nonatomic, copy, nullable) void (^onConfirm)(void);
@property(nonatomic, assign) BOOL isViewer;
@property(nonatomic, strong) UIView *scrimView;
@property(nonatomic, strong) UIView *cardView;
@property(nonatomic, strong) NSLayoutConstraint *bottomConstraint;
@property(nonatomic, strong) UIButton *actionCopyButton;
@end

@implementation RBContextSheetController

+ (void)showConfirmFrom:(UIViewController *)presenter
                  title:(NSString *)title
                message:(nullable NSString *)message
           confirmTitle:(NSString *)confirmTitle
                 danger:(BOOL)danger
              onConfirm:(void (^)(void))onConfirm {
  RBContextSheetController *sheet = [RBContextSheetController new];
  sheet.sheetTitle = title ?: @"";
  sheet.sheetBody = message ?: @"";
  sheet.confirmTitle = confirmTitle ?: RBL(@"确认", @"Confirm");
  sheet.confirmDanger = danger;
  sheet.onConfirm = onConfirm;
  sheet.isViewer = NO;
  sheet.modalPresentationStyle = UIModalPresentationOverFullScreen;
  sheet.modalTransitionStyle = UIModalTransitionStyleCrossDissolve;
  [(presenter ?: RBTopController()) presentViewController:sheet animated:NO completion:nil];
}

+ (void)showContentViewerFrom:(UIViewController *)presenter
                        title:(NSString *)title
                         meta:(nullable NSString *)meta
                         body:(NSString *)body {
  RBContextSheetController *sheet = [RBContextSheetController new];
  sheet.sheetTitle = title ?: @"";
  sheet.sheetMeta = meta;
  sheet.sheetBody = body ?: @"";
  sheet.isViewer = YES;
  sheet.modalPresentationStyle = UIModalPresentationOverFullScreen;
  sheet.modalTransitionStyle = UIModalTransitionStyleCrossDissolve;
  [(presenter ?: RBTopController()) presentViewController:sheet animated:NO completion:nil];
}

- (void)viewDidLoad {
  [super viewDidLoad];
  self.view.backgroundColor = UIColor.clearColor;

  self.scrimView = [UIView new];
  self.scrimView.translatesAutoresizingMaskIntoConstraints = NO;
  self.scrimView.backgroundColor = RBThemeScrim();
  self.scrimView.alpha = 0.0;
  [self.scrimView addGestureRecognizer:[[UITapGestureRecognizer alloc] initWithTarget:self action:@selector(dismissSheet)]];
  [self.view addSubview:self.scrimView];

  self.cardView = [UIView new];
  self.cardView.translatesAutoresizingMaskIntoConstraints = NO;
  self.cardView.backgroundColor = RBThemeElevated();
  self.cardView.layer.cornerRadius = 24.0;
  self.cardView.layer.maskedCorners = kCALayerMinXMinYCorner | kCALayerMaxXMinYCorner;
  self.cardView.clipsToBounds = YES;
  [self.view addSubview:self.cardView];

  UIView *handle = [UIView new];
  handle.translatesAutoresizingMaskIntoConstraints = NO;
  handle.backgroundColor = RBThemeBorder();
  handle.layer.cornerRadius = 2.0;

  UILabel *titleLbl = [UILabel new];
  titleLbl.translatesAutoresizingMaskIntoConstraints = NO;
  titleLbl.text = self.sheetTitle;
  titleLbl.textColor = RBThemeTextPrimary();
  titleLbl.font = RBThemeFont(17.0, UIFontWeightBold);
  titleLbl.numberOfLines = 0;

  UIStackView *stack = [[UIStackView alloc] initWithArrangedSubviews:@[titleLbl]];
  stack.translatesAutoresizingMaskIntoConstraints = NO;
  stack.axis = UILayoutConstraintAxisVertical;
  stack.spacing = 10.0;

  if (self.sheetMeta.length) {
    UILabel *metaLbl = [UILabel new];
    metaLbl.text = self.sheetMeta;
    metaLbl.textColor = RBThemeTextMuted();
    metaLbl.font = RBThemeFont(12.5, UIFontWeightMedium);
    metaLbl.numberOfLines = 0;
    [stack addArrangedSubview:metaLbl];
  }

  if (self.isViewer) {
    UIView *codeCard = RBThemeCard(12.0);
    codeCard.backgroundColor = RBThemeSecondaryFill();
    UITextView *tv = [UITextView new];
    tv.translatesAutoresizingMaskIntoConstraints = NO;
    tv.text = self.sheetBody;
    tv.editable = NO;
    tv.backgroundColor = UIColor.clearColor;
    tv.textColor = RBThemeTextPrimary();
    tv.font = [UIFont monospacedSystemFontOfSize:12.0 weight:UIFontWeightRegular];
    [codeCard addSubview:tv];
    [NSLayoutConstraint activateConstraints:@[
      [tv.topAnchor constraintEqualToAnchor:codeCard.topAnchor constant:8.0],
      [tv.leadingAnchor constraintEqualToAnchor:codeCard.leadingAnchor constant:10.0],
      [tv.trailingAnchor constraintEqualToAnchor:codeCard.trailingAnchor constant:-10.0],
      [tv.bottomAnchor constraintEqualToAnchor:codeCard.bottomAnchor constant:-8.0],
      [codeCard.heightAnchor constraintGreaterThanOrEqualToConstant:160.0],
      [codeCard.heightAnchor constraintLessThanOrEqualToConstant:360.0],
    ]];
    [stack addArrangedSubview:codeCard];
  } else if (self.sheetBody.length) {
    UILabel *msgLbl = [UILabel new];
    msgLbl.text = self.sheetBody;
    msgLbl.textColor = RBThemeTextSecondary();
    msgLbl.font = RBThemeFont(14.5, UIFontWeightRegular);
    msgLbl.numberOfLines = 0;
    [stack addArrangedSubview:msgLbl];
  }

  UIStackView *actions = [UIStackView new];
  actions.axis = UILayoutConstraintAxisHorizontal;
  actions.distribution = UIStackViewDistributionFillEqually;
  actions.spacing = 10.0;

  UIButton *cancelBtn = [UIButton buttonWithType:UIButtonTypeSystem];
  RBThemeStyleButton(cancelBtn, self.isViewer ? RBL(@"关闭", @"Close") : RBL(@"取消", @"Cancel"), NO);
  [cancelBtn.heightAnchor constraintEqualToConstant:44.0].active = YES;
  [cancelBtn addTarget:self action:@selector(dismissSheet) forControlEvents:UIControlEventTouchUpInside];
  [actions addArrangedSubview:cancelBtn];

  if (self.isViewer) {
    UIButton *copyButton = [UIButton buttonWithType:UIButtonTypeSystem];
    RBThemeStyleButton(copyButton, RBL(@"复制内容", @"Copy"), YES);
    [copyButton.heightAnchor constraintEqualToConstant:44.0].active = YES;
    [copyButton addTarget:self action:@selector(copyTapped) forControlEvents:UIControlEventTouchUpInside];
    self.actionCopyButton = copyButton;
    [actions addArrangedSubview:copyButton];
  } else {
    UIButton *okBtn = [UIButton buttonWithType:UIButtonTypeSystem];
    RBThemeStyleButton(okBtn, self.confirmTitle, YES);
    if (self.confirmDanger) {
      okBtn.backgroundColor = RBThemeDanger();
      [okBtn setTitleColor:UIColor.whiteColor forState:UIControlStateNormal];
    }
    [okBtn.heightAnchor constraintEqualToConstant:44.0].active = YES;
    [okBtn addTarget:self action:@selector(confirmTapped) forControlEvents:UIControlEventTouchUpInside];
    [actions addArrangedSubview:okBtn];
  }
  [stack addArrangedSubview:actions];

  [self.cardView addSubview:handle];
  [self.cardView addSubview:stack];

  self.bottomConstraint = [self.cardView.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor constant:420.0];
  [NSLayoutConstraint activateConstraints:@[
    [self.scrimView.topAnchor constraintEqualToAnchor:self.view.topAnchor],
    [self.scrimView.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
    [self.scrimView.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
    [self.scrimView.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
    [self.cardView.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
    [self.cardView.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
    self.bottomConstraint,
    [handle.topAnchor constraintEqualToAnchor:self.cardView.topAnchor constant:10.0],
    [handle.centerXAnchor constraintEqualToAnchor:self.cardView.centerXAnchor],
    [handle.widthAnchor constraintEqualToConstant:36.0],
    [handle.heightAnchor constraintEqualToConstant:4.0],
    [stack.topAnchor constraintEqualToAnchor:handle.bottomAnchor constant:14.0],
    [stack.leadingAnchor constraintEqualToAnchor:self.cardView.leadingAnchor constant:20.0],
    [stack.trailingAnchor constraintEqualToAnchor:self.cardView.trailingAnchor constant:-20.0],
    [stack.bottomAnchor constraintEqualToAnchor:self.cardView.safeAreaLayoutGuide.bottomAnchor constant:-18.0],
  ]];
}

- (void)viewDidAppear:(BOOL)animated {
  [super viewDidAppear:animated];
  [self.view layoutIfNeeded];
  self.bottomConstraint.constant = 0.0;
  [UIView animateWithDuration:0.24 delay:0 options:UIViewAnimationOptionCurveEaseOut animations:^{
    self.scrimView.alpha = 1.0;
    [self.view layoutIfNeeded];
  } completion:nil];
}

- (void)dismissSheet {
  self.bottomConstraint.constant = 480.0;
  [UIView animateWithDuration:0.20 delay:0 options:UIViewAnimationOptionCurveEaseIn animations:^{
    self.scrimView.alpha = 0.0;
    [self.view layoutIfNeeded];
  } completion:^(BOOL finished) {
    (void)finished;
    [self dismissViewControllerAnimated:NO completion:nil];
  }];
}

- (void)confirmTapped {
  void (^cb)(void) = self.onConfirm;
  [self dismissViewControllerAnimated:NO completion:^{
    if (cb) cb();
  }];
}

- (void)copyTapped {
  UIPasteboard.generalPasteboard.string = self.sheetBody ?: @"";
  [self.actionCopyButton setTitle:RBL(@"已复制", @"Copied") forState:UIControlStateNormal];
}

@end

#pragma mark - RBContextChartView

@interface RBContextChartView ()
@property(nonatomic, strong) NSMutableArray<NSDictionary *> *hitTiles;
@end

@implementation RBContextChartView

- (instancetype)initWithFrame:(CGRect)frame {
  self = [super initWithFrame:frame];
  if (self) {
    self.backgroundColor = UIColor.clearColor;
    self.contentMode = UIViewContentModeRedraw;
    _hitTiles = [NSMutableArray array];
    UITapGestureRecognizer *tap = [[UITapGestureRecognizer alloc] initWithTarget:self action:@selector(handleTap:)];
    [self addGestureRecognizer:tap];
  }
  return self;
}

- (CGSize)intrinsicContentSize {
  return CGSizeMake(UIViewNoIntrinsicMetric, self.mode == 1 ? 184.0 : 194.0);
}

- (void)setSnapshot:(NSDictionary *)snapshot {
  _snapshot = [snapshot copy];
  [self setNeedsDisplay];
}

- (void)setMode:(NSInteger)mode {
  if (_mode == mode) return;
  _mode = mode;
  [self invalidateIntrinsicContentSize];
  [self setNeedsDisplay];
}

- (void)handleTap:(UITapGestureRecognizer *)tap {
  if (!self.onCategorySelected || self.mode != 0) return;
  CGPoint pt = [tap locationInView:self];
  for (NSDictionary *entry in self.hitTiles) {
    CGRect r = [entry[@"rect"] CGRectValue];
    if (CGRectContainsPoint(r, pt)) {
      self.onCategorySelected(entry[@"category"]);
      return;
    }
  }
}

- (void)drawRect:(CGRect)rect {
  [super drawRect:rect];
  CGContextRef ctx = UIGraphicsGetCurrentContext();
  if (!ctx) return;

  CGFloat w = CGRectGetWidth(self.bounds);
  CGFloat h = CGRectGetHeight(self.bounds);
  if (w <= 0 || h <= 0) return;

  NSDictionary *bd = RBCtxDict(self.snapshot[@"breakdown"]) ?: @{};
  NSInteger sysTok = MAX(0, RBCtxInt(bd[@"systemTokens"], 0));
  NSInteger toolsTok = MAX(0, RBCtxInt(bd[@"toolsTokens"], 0));
  NSInteger resTok = MAX(0, RBCtxInt(bd[@"toolResultsTokens"], 0));
  NSInteger convTok = MAX(0, RBCtxInt(bd[@"conversationTokens"], 0));
  NSInteger remTok = MAX(0, RBCtxInt(bd[@"remainingTokens"], 0));
  NSInteger winTok = MAX(0, RBCtxInt(self.snapshot[@"contextWindowTokens"], 0));
  NSInteger totalCap = MAX(sysTok + toolsTok + resTok + convTok + remTok, winTok);
  if (totalCap <= 0) totalCap = 1;

  CGFloat barAreaH = 28.0;
  CGFloat chartH = MAX(100.0, h - barAreaH - 8.0);
  [self.hitTiles removeAllObjects];

  if (self.mode == 1) {
    NSInteger cols = 10, rows = 6, cells = cols * rows;
    CGFloat gap = 4.0;
    CGFloat cw = (w - gap * (cols - 1)) / cols;
    CGFloat ch = (chartH - gap * (rows - 1)) / rows;
    NSInteger sysC = sysTok > 0 ? MAX(1, (NSInteger)llround((double)sysTok / totalCap * cells)) : 0;
    NSInteger toolC = toolsTok > 0 ? MAX(1, (NSInteger)llround((double)toolsTok / totalCap * cells)) : 0;
    NSInteger resC = resTok > 0 ? MAX(1, (NSInteger)llround((double)resTok / totalCap * cells)) : 0;
    NSInteger convC = convTok > 0 ? MAX(1, (NSInteger)llround((double)convTok / totalCap * cells)) : 0;
    while (sysC + toolC + resC + convC > cells) {
      if (convC > 1) convC--;
      else if (resC > 1) resC--;
      else if (toolC > 1) toolC--;
      else if (sysC > 0) sysC--;
      else break;
    }
    NSInteger idx = 0;
    for (NSInteger r = 0; r < rows; r++) {
      for (NSInteger c = 0; c < cols; c++) {
        CGRect cr = CGRectMake(c * (cw + gap), r * (ch + gap), cw, ch);
        UIColor *fill = RBThemeSecondaryFill();
        if (idx < sysC) fill = RBCtxCategoryColor(@"system", NO);
        else if (idx < sysC + toolC) fill = RBCtxCategoryColor(@"tools", NO);
        else if (idx < sysC + toolC + resC) fill = RBCtxCategoryColor(@"tool_results", NO);
        else if (idx < sysC + toolC + resC + convC) fill = RBCtxCategoryColor(@"conversation", NO);
        [fill setFill];
        [[UIBezierPath bezierPathWithRoundedRect:cr cornerRadius:4.0] fill];
        idx++;
      }
    }
  } else {
    CGFloat gap = 6.0;
    NSInteger usedTok = sysTok + toolsTok + resTok + convTok;
    CGFloat usedFrac = MIN(1.0, MAX(0.0, (CGFloat)usedTok / (CGFloat)totalCap));
    CGFloat usedW = 0.0;
    if (usedTok <= 0) usedW = 0.0;
    else if (remTok <= 0) usedW = w;
    else usedW = MAX(w * 0.36, MIN(w - gap - w * 0.22, w * usedFrac));

    if (usedW > 0 && usedTok > 0) {
      NSArray<NSString *> *cats = @[@"system", @"tools", @"tool_results", @"conversation"];
      NSInteger vals[4] = { sysTok, toolsTok, resTok, convTok };
      NSInteger activeCount = 0;
      for (int i = 0; i < 4; i++) if (vals[i] > 0) activeCount++;
      CGFloat availH = MAX(1.0, chartH - MAX(0, activeCount - 1) * gap);
      CGFloat minTileH = 18.0;
      CGFloat heights[4] = {0, 0, 0, 0};
      CGFloat smallSum = 0.0;
      NSInteger largeSum = 0;
      for (int i = 0; i < 4; i++) {
        if (vals[i] <= 0) continue;
        CGFloat prop = availH * ((CGFloat)vals[i] / (CGFloat)usedTok);
        if (prop < minTileH) { heights[i] = minTileH; smallSum += minTileH; }
        else largeSum += vals[i];
      }
      CGFloat restH = MAX(0.0, availH - smallSum);
      for (int i = 0; i < 4; i++) {
        if (vals[i] > 0 && heights[i] == 0.0) {
          heights[i] = largeSum > 0 ? restH * ((CGFloat)vals[i] / (CGFloat)largeSum) : minTileH;
        }
      }
      CGFloat curY = 0.0;
      for (int i = 0; i < 4; i++) {
        if (vals[i] <= 0) continue;
        CGFloat th = MIN(heights[i], MAX(4.0, chartH - curY));
        CGRect tr = CGRectMake(0.0, curY, usedW, th);
        [self.hitTiles addObject:@{ @"category": cats[i], @"rect": [NSValue valueWithCGRect:tr] }];
        [self drawTileIn:ctx rect:tr fill:RBCtxCategoryColor(cats[i], YES) stroke:RBCtxCategoryColor(cats[i], NO)
                   title:RBCtxCategoryTitle(cats[i]) value:RBContextFormatTokens(vals[i]) hatched:NO];
        curY += th + gap;
      }
    }

    if (remTok > 0 || usedTok <= 0) {
      CGFloat rx = usedW > 0 ? usedW + gap : 0.0;
      if (rx < w) {
        CGRect rr = CGRectMake(rx, 0.0, w - rx, chartH);
        NSInteger remPct = totalCap > 0 ? (NSInteger)llround(100.0 * remTok / totalCap) : 100;
        NSString *sub = remTok > 0
            ? [NSString stringWithFormat:@"%@ · %ld%%", RBContextFormatTokens(remTok), (long)remPct]
            : RBL(@"等待请求数据", @"Waiting for turn");
        [self.hitTiles addObject:@{ @"category": @"all", @"rect": [NSValue valueWithCGRect:rr] }];
        [self drawTileIn:ctx rect:rr fill:RBThemeSecondaryFill() stroke:RBThemeBorder()
                   title:RBL(@"剩余空间", @"Remaining") value:sub hatched:YES];
      }
    }
  }

  // Compaction threshold track & marker
  CGFloat trackTop = chartH + 10.0;
  CGFloat trackH = 6.0;
  CGRect trackRect = CGRectMake(0, trackTop, w, trackH);
  [RBThemeSecondaryFill() setFill];
  [[UIBezierPath bezierPathWithRoundedRect:trackRect cornerRadius:3.0] fill];

  NSInteger usedTok = sysTok + toolsTok + resTok + convTok;
  CGFloat usedFrac = MIN(1.0, MAX(0.0, (CGFloat)usedTok / (CGFloat)totalCap));
  if (usedFrac > 0.0) {
    NSString *health = RBCtxStr(self.snapshot[@"health"]);
    UIColor *barCol = [UIColor colorWithRed:0.133 green:0.620 blue:0.325 alpha:1.0];
    if ([health isEqualToString:@"over_threshold"]) barCol = RBThemeDanger();
    else if ([health isEqualToString:@"near_threshold"] || [health isEqualToString:@"elevated"]) {
      barCol = [UIColor colorWithRed:0.851 green:0.467 blue:0.024 alpha:1.0];
    }
    [barCol setFill];
    CGRect fillR = CGRectMake(0, trackTop, MAX(trackH, w * usedFrac), trackH);
    [[UIBezierPath bezierPathWithRoundedRect:fillR cornerRadius:3.0] fill];
  }

  NSDictionary *comp = RBCtxDict(self.snapshot[@"compaction"]);
  BOOL enabled = comp && [comp[@"enabled"] respondsToSelector:@selector(boolValue)] ? [comp[@"enabled"] boolValue] : NO;
  NSInteger thTok = comp ? MAX(0, RBCtxInt(comp[@"thresholdTokens"], 0)) : 0;
  if (enabled && thTok > 0 && totalCap > 0) {
    CGFloat thFrac = MIN(1.0, MAX(0.0, (CGFloat)thTok / (CGFloat)totalCap));
    CGFloat tx = MAX(2.0, MIN(w - 2.0, w * thFrac));
    [RBThemeDanger() setFill];
    [[UIBezierPath bezierPathWithRoundedRect:CGRectMake(tx - 1.25, trackTop - 3.0, 2.5, trackH + 6.0) cornerRadius:1.25] fill];

    NSString *tick = [RBL(@"阈值 ", @"Limit ") stringByAppendingString:RBContextFormatTokens(thTok)];
    NSDictionary *attrs = @{ NSFontAttributeName: RBThemeFont(10.5, UIFontWeightSemibold), NSForegroundColorAttributeName: RBThemeDanger() };
    CGSize sz = [tick sizeWithAttributes:attrs];
    CGFloat lx = MAX(0.0, MIN(w - sz.width, tx - sz.width * 0.5));
    [tick drawAtPoint:CGPointMake(lx, trackTop + trackH + 4.0) withAttributes:attrs];
  }
}

- (void)drawTileIn:(CGContextRef)ctx
              rect:(CGRect)r
              fill:(UIColor *)fill
            stroke:(UIColor *)stroke
             title:(NSString *)title
             value:(NSString *)value
           hatched:(BOOL)hatched {
  if (r.size.width < 2.0 || r.size.height < 2.0) return;
  UIBezierPath *path = [UIBezierPath bezierPathWithRoundedRect:r cornerRadius:12.0];
  [fill setFill];
  [path fill];

  if (hatched) {
    CGContextSaveGState(ctx);
    [path addClip];
    [[RBThemeBorder() colorWithAlphaComponent:0.45] setStroke];
    CGContextSetLineWidth(ctx, 1.0);
    CGFloat step = 10.0;
    CGFloat span = r.size.width + r.size.height;
    for (CGFloat x = r.origin.x - r.size.height; x < r.origin.x + span; x += step) {
      CGContextMoveToPoint(ctx, x, CGRectGetMaxY(r));
      CGContextAddLineToPoint(ctx, x + r.size.height, r.origin.y);
    }
    CGContextStrokePath(ctx);
    CGContextRestoreGState(ctx);
  }

  [stroke setStroke];
  path.lineWidth = 1.0;
  [path stroke];

  CGFloat pad = 10.0;
  if (r.size.height >= 40.0 && r.size.width >= 72.0) {
    UIColor *tCol = hatched ? RBThemeTextSecondary() : stroke;
    [title drawAtPoint:CGPointMake(r.origin.x + pad, r.origin.y + 7.0)
        withAttributes:@{ NSFontAttributeName: RBThemeFont(12.0, UIFontWeightBold), NSForegroundColorAttributeName: tCol }];
    UIColor *vCol = hatched ? RBThemeTextMuted() : stroke;
    [value drawAtPoint:CGPointMake(r.origin.x + pad, r.origin.y + 23.0)
        withAttributes:@{ NSFontAttributeName: RBThemeFont(11.5, UIFontWeightMedium), NSForegroundColorAttributeName: vCol }];
  } else if (r.size.height >= 18.0 && r.size.width >= 68.0) {
    NSString *line = [NSString stringWithFormat:@"%@ %@", title, value];
    UIColor *tCol = hatched ? RBThemeTextSecondary() : stroke;
    [line drawAtPoint:CGPointMake(r.origin.x + pad, r.origin.y + (r.size.height - 13.0) * 0.5)
       withAttributes:@{ NSFontAttributeName: RBThemeFont(10.5, UIFontWeightBold), NSForegroundColorAttributeName: tCol }];
  }
}

@end

#pragma mark - RBContextViewController

@interface RBContextViewController ()
@property(nonatomic, copy) NSString *agentId;
@property(nonatomic, copy) NSString *agentName;
@property(nonatomic, copy) NSDictionary *snapshot;
@property(nonatomic, copy) NSString *selectedCategory;
@property(nonatomic, assign) NSInteger chartMode;
@property(nonatomic, assign) BOOL compacting;
@property(nonatomic, strong) UIScrollView *scrollView;
@property(nonatomic, strong) UIStackView *rootStack;
@property(nonatomic, strong) UILabel *statusLabel;
@end

@implementation RBContextViewController

- (instancetype)initWithAgentId:(NSString *)agentId agentName:(nullable NSString *)agentName {
  self = [super init];
  if (self) {
    _agentId = [agentId copy] ?: @"main";
    _agentName = [agentName copy] ?: _agentId;
    _selectedCategory = @"all";
    _chartMode = 0;
  }
  return self;
}

- (void)viewDidLoad {
  [super viewDidLoad];
  self.title = RBL(@"上下文窗口", @"Context Window");
  self.view.backgroundColor = RBThemeChrome();

  UIBarButtonItem *refreshBtn = [[UIBarButtonItem alloc]
      initWithTitle:RBL(@"刷新", @"Refresh")
              style:UIBarButtonItemStylePlain
             target:self
             action:@selector(reloadContext)];
  self.navigationItem.rightBarButtonItem = refreshBtn;

  self.scrollView = [UIScrollView new];
  self.scrollView.translatesAutoresizingMaskIntoConstraints = NO;
  self.scrollView.alwaysBounceVertical = YES;
  [self.view addSubview:self.scrollView];

  self.rootStack = [UIStackView new];
  self.rootStack.translatesAutoresizingMaskIntoConstraints = NO;
  self.rootStack.axis = UILayoutConstraintAxisVertical;
  self.rootStack.spacing = 12.0;
  [self.scrollView addSubview:self.rootStack];

  self.statusLabel = [UILabel new];
  self.statusLabel.font = RBThemeFont(12.5, UIFontWeightRegular);
  self.statusLabel.textColor = RBThemeTextSecondary();
  self.statusLabel.numberOfLines = 0;

  [NSLayoutConstraint activateConstraints:@[
    [self.scrollView.topAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.topAnchor],
    [self.scrollView.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
    [self.scrollView.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
    [self.scrollView.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
    [self.rootStack.topAnchor constraintEqualToAnchor:self.scrollView.topAnchor constant:14.0],
    [self.rootStack.leadingAnchor constraintEqualToAnchor:self.scrollView.leadingAnchor constant:16.0],
    [self.rootStack.trailingAnchor constraintEqualToAnchor:self.scrollView.trailingAnchor constant:-16.0],
    [self.rootStack.bottomAnchor constraintEqualToAnchor:self.scrollView.bottomAnchor constant:-28.0],
    [self.rootStack.widthAnchor constraintEqualToAnchor:self.scrollView.widthAnchor constant:-32.0],
  ]];

  [self render];
  [self reloadContext];
}

- (void)reloadContext {
  NSString *base = RBConnection.shared.serverURL;
  NSString *token = RBConnection.shared.deviceToken;
  if (!base.length || !token.length) {
    self.statusLabel.text = RBL(@"请先连接 Host。", @"Connect to Host first.");
    return;
  }
  self.statusLabel.text = RBL(@"正在加载上下文快照…", @"Loading context snapshot…");
  NSString *encId = [self.agentId stringByAddingPercentEncodingWithAllowedCharacters:NSCharacterSet.URLPathAllowedCharacterSet] ?: self.agentId;
  NSURL *url = [NSURL URLWithString:[NSString stringWithFormat:@"%@/local/context/%@?includeItems=1", base, encId]];
  NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
  req.timeoutInterval = 20;
  [req setValue:[@"Bearer " stringByAppendingString:token] forHTTPHeaderField:@"Authorization"];
  __weak typeof(self) weak = self;
  [[RBHTTPSession() dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
    (void)resp;
    NSDictionary *json = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    dispatch_async(dispatch_get_main_queue(), ^{
      typeof(self) strong = weak;
      if (!strong) return;
      if (err || !RBCtxDict(json)) {
        strong.statusLabel.text = err.localizedDescription ?: RBL(@"加载失败", @"Failed to load");
        return;
      }
      strong.snapshot = json;
      strong.statusLabel.text = @"";
      [strong render];
    });
  }] resume];
}

- (void)render {
  for (UIView *sub in [self.rootStack.arrangedSubviews copy]) {
    [self.rootStack removeArrangedSubview:sub];
    [sub removeFromSuperview];
  }
  if (self.statusLabel.text.length) [self.rootStack addArrangedSubview:self.statusLabel];

  NSDictionary *snap = self.snapshot;
  if (!snap) return;

  // Card 1: Capacity, Prompt Cache, Magpie Treemap/Grid, Breakdown
  UIView *overviewCard = RBThemeCard(16.0);
  UIStackView *ov = [UIStackView new];
  ov.translatesAutoresizingMaskIntoConstraints = NO;
  ov.axis = UILayoutConstraintAxisVertical;
  ov.spacing = 10.0;
  [overviewCard addSubview:ov];
  [NSLayoutConstraint activateConstraints:@[
    [ov.topAnchor constraintEqualToAnchor:overviewCard.topAnchor constant:16.0],
    [ov.leadingAnchor constraintEqualToAnchor:overviewCard.leadingAnchor constant:16.0],
    [ov.trailingAnchor constraintEqualToAnchor:overviewCard.trailingAnchor constant:-16.0],
    [ov.bottomAnchor constraintEqualToAnchor:overviewCard.bottomAnchor constant:-16.0],
  ]];

  NSString *modelLine = RBCtxStr(snap[@"model"]);
  NSString *prov = RBCtxStr(snap[@"providerName"]);
  if (prov.length && modelLine.length) modelLine = [NSString stringWithFormat:@"%@ · %@", prov, modelLine];
  if (!modelLine.length) modelLine = self.agentName;
  UILabel *hdr = [UILabel new];
  hdr.text = modelLine;
  hdr.font = RBThemeFont(12.5, UIFontWeightSemibold);
  hdr.textColor = RBThemeTextSecondary();
  [ov addArrangedSubview:hdr];

  NSInteger used = MAX(0, RBCtxInt(snap[@"usedTokens"], 0));
  NSInteger win = MAX(0, RBCtxInt(snap[@"contextWindowTokens"], 0));
  NSInteger pct = MAX(0, RBCtxInt(snap[@"usagePercent"], 0));
  UILabel *hero = [UILabel new];
  hero.text = win > 0
      ? [NSString stringWithFormat:@"%@ / %@ (%ld%%)", RBContextFormatTokens(used), RBContextFormatTokens(win), (long)pct]
      : [RBContextFormatTokens(used) stringByAppendingString:@" tokens"];
  hero.font = [UIFont monospacedDigitSystemFontOfSize:22.0 weight:UIFontWeightBold];
  hero.textColor = RBThemeTextPrimary();
  [ov addArrangedSubview:hero];

  NSDictionary *pc = RBCtxDict(snap[@"promptCache"]);
  if (pc && (RBCtxInt(pc[@"cacheReadTokens"], 0) > 0 || [pc[@"supported"] boolValue])) {
    double hit = [pc[@"hitRatePercent"] respondsToSelector:@selector(doubleValue)] ? [pc[@"hitRatePercent"] doubleValue] : 0.0;
    UILabel *pcLbl = [UILabel new];
    pcLbl.text = [NSString stringWithFormat:@"%@ %.0f%% · %@ %@ · %@ %@",
                  RBL(@"提示词缓存命中", @"Prompt cache"), hit,
                  RBL(@"读取", @"read"), RBContextFormatTokens(RBCtxInt(pc[@"cacheReadTokens"], 0)),
                  RBL(@"写入", @"write"), RBContextFormatTokens(RBCtxInt(pc[@"cacheWriteTokens"], 0))];
    pcLbl.font = RBThemeFont(12.0, UIFontWeightMedium);
    pcLbl.textColor = RBThemeTextSecondary();
    [ov addArrangedSubview:pcLbl];

    RBContextProgressView *pcBar = [RBContextProgressView new];
    pcBar.fillColor = [UIColor colorWithRed:0.133 green:0.620 blue:0.325 alpha:1.0];
    pcBar.progress = (CGFloat)MAX(0.0, MIN(1.0, hit / 100.0));
    [ov addArrangedSubview:pcBar];
  }

  RBContextChartView *chart = [RBContextChartView new];
  chart.mode = self.chartMode;
  chart.snapshot = snap;
  __weak typeof(self) weak = self;
  chart.onCategorySelected = ^(NSString *category) {
    weak.selectedCategory = category ?: @"all";
    [weak render];
  };
  [ov addArrangedSubview:chart];

  RBSegmentControl *seg = [[RBSegmentControl alloc] initWithItems:@[RBL(@"区块", @"Blocks"), RBL(@"网格", @"Grid")]];
  seg.selectedSegmentIndex = self.chartMode;
  [seg addTarget:self action:@selector(chartModeChanged:) forControlEvents:UIControlEventValueChanged];
  [ov addArrangedSubview:seg];

  NSDictionary *bd = RBCtxDict(snap[@"breakdown"]) ?: @{};
  for (NSArray *spec in @[
    @[@"system", @(RBCtxInt(bd[@"systemTokens"], 0))],
    @[@"tools", @(RBCtxInt(bd[@"toolsTokens"], 0))],
    @[@"tool_results", @(RBCtxInt(bd[@"toolResultsTokens"], 0))],
    @[@"conversation", @(RBCtxInt(bd[@"conversationTokens"], 0))],
  ]) {
    UILabel *row = [UILabel new];
    row.text = [NSString stringWithFormat:@"● %@  %@", RBCtxCategoryTitle(spec[0]), RBContextFormatTokens([spec[1] integerValue])];
    row.font = RBThemeFont(12.5, UIFontWeightRegular);
    row.textColor = RBThemeTextSecondary();
    [ov addArrangedSubview:row];
  }
  [self.rootStack addArrangedSubview:overviewCard];

  // Card 2: Compaction Threshold + Manual Forced Compaction
  UIView *compCard = RBThemeCard(16.0);
  UIStackView *cs = [UIStackView new];
  cs.translatesAutoresizingMaskIntoConstraints = NO;
  cs.axis = UILayoutConstraintAxisVertical;
  cs.spacing = 10.0;
  [compCard addSubview:cs];
  [NSLayoutConstraint activateConstraints:@[
    [cs.topAnchor constraintEqualToAnchor:compCard.topAnchor constant:16.0],
    [cs.leadingAnchor constraintEqualToAnchor:compCard.leadingAnchor constant:16.0],
    [cs.trailingAnchor constraintEqualToAnchor:compCard.trailingAnchor constant:-16.0],
    [cs.bottomAnchor constraintEqualToAnchor:compCard.bottomAnchor constant:-16.0],
  ]];

  NSDictionary *comp = RBCtxDict(snap[@"compaction"]) ?: @{};
  BOOL enabled = [comp[@"enabled"] respondsToSelector:@selector(boolValue)] ? [comp[@"enabled"] boolValue] : NO;
  NSInteger thTok = MAX(0, RBCtxInt(comp[@"thresholdTokens"], 0));
  UILabel *thLbl = [UILabel new];
  thLbl.text = !enabled
      ? RBL(@"自动压缩已关闭", @"Auto-compaction disabled")
      : [NSString stringWithFormat:@"%@: %@ tokens", RBL(@"当前后端压缩阈值", @"Backend Compaction Threshold"), RBContextFormatTokens(thTok)];
  thLbl.font = RBThemeFont(14.0, UIFontWeightSemibold);
  thLbl.textColor = RBThemeTextPrimary();
  thLbl.numberOfLines = 0;
  [cs addArrangedSubview:thLbl];

  UIButton *compactBtn = [UIButton buttonWithType:UIButtonTypeSystem];
  RBThemeStyleButton(compactBtn, self.compacting ? RBL(@"正在强制压缩…", @"Compacting…") : RBL(@"手动强制压缩上下文", @"Force Compact Context"), YES);
  compactBtn.enabled = !self.compacting;
  [compactBtn.heightAnchor constraintEqualToConstant:44.0].active = YES;
  [compactBtn addTarget:self action:@selector(confirmCompactTapped) forControlEvents:UIControlEventTouchUpInside];
  [cs addArrangedSubview:compactBtn];

  if (self.compacting) {
    RBContextProgressView *prog = [RBContextProgressView new];
    prog.indeterminate = YES;
    [cs addArrangedSubview:prog];
  }
  [self.rootStack addArrangedSubview:compCard];

  // Card 3: Filterable Context Items
  UIView *itemsCard = RBThemeCard(16.0);
  UIStackView *is = [UIStackView new];
  is.translatesAutoresizingMaskIntoConstraints = NO;
  is.axis = UILayoutConstraintAxisVertical;
  is.spacing = 8.0;
  [itemsCard addSubview:is];
  [NSLayoutConstraint activateConstraints:@[
    [is.topAnchor constraintEqualToAnchor:itemsCard.topAnchor constant:16.0],
    [is.leadingAnchor constraintEqualToAnchor:itemsCard.leadingAnchor constant:16.0],
    [is.trailingAnchor constraintEqualToAnchor:itemsCard.trailingAnchor constant:-16.0],
    [is.bottomAnchor constraintEqualToAnchor:itemsCard.bottomAnchor constant:-16.0],
  ]];

  UILabel *secLbl = [UILabel new];
  secLbl.text = RBL(@"上下文内容明细", @"Context Contents");
  secLbl.font = RBThemeFont(14.5, UIFontWeightBold);
  secLbl.textColor = RBThemeTextPrimary();
  [is addArrangedSubview:secLbl];

  NSArray *cats = @[@"all", @"system", @"tools", @"tool_results", @"conversation"];
  NSMutableArray *catTitles = [NSMutableArray array];
  for (NSString *c in cats) [catTitles addObject:RBCtxCategoryTitle(c)];
  RBSegmentControl *catSeg = [[RBSegmentControl alloc] initWithItems:catTitles];
  NSUInteger selIdx = [cats indexOfObject:self.selectedCategory];
  catSeg.selectedSegmentIndex = selIdx == NSNotFound ? 0 : (NSInteger)selIdx;
  [catSeg addTarget:self action:@selector(categorySegmentChanged:) forControlEvents:UIControlEventValueChanged];
  [is addArrangedSubview:catSeg];

  NSArray *items = RBCtxArr(snap[@"items"]) ?: @[];
  NSInteger rendered = 0;
  for (NSUInteger i = 0; i < items.count && rendered < 60; i++) {
    NSDictionary *item = RBCtxDict(items[i]);
    if (!item) continue;
    NSString *cat = RBCtxStr(item[@"category"]);
    if (![self.selectedCategory isEqualToString:@"all"] && ![self.selectedCategory isEqualToString:cat]) continue;

    UIButton *rowBtn = [UIButton buttonWithType:UIButtonTypeCustom];
    rowBtn.tag = (NSInteger)i;
    rowBtn.backgroundColor = RBThemeSecondaryFill();
    rowBtn.layer.cornerRadius = 12.0;
    [rowBtn addTarget:self action:@selector(itemRowTapped:) forControlEvents:UIControlEventTouchUpInside];

    UIView *dot = [UIView new];
    dot.translatesAutoresizingMaskIntoConstraints = NO;
    dot.userInteractionEnabled = NO;
    dot.backgroundColor = RBCtxCategoryColor(cat, NO);
    dot.layer.cornerRadius = 4.0;

    NSString *title = RBCtxStr(item[@"title"]);
    if (!title.length) title = RBCtxCategoryTitle(cat);
    UILabel *tLbl = [UILabel new];
    tLbl.userInteractionEnabled = NO;
    tLbl.text = title;
    tLbl.font = RBThemeFont(13.0, UIFontWeightSemibold);
    tLbl.textColor = RBThemeTextPrimary();

    UILabel *tokLbl = [UILabel new];
    tokLbl.userInteractionEnabled = NO;
    tokLbl.text = [RBContextFormatTokens(RBCtxInt(item[@"tokens"], 0)) stringByAppendingString:@" tok"];
    tokLbl.font = [UIFont monospacedDigitSystemFontOfSize:11.5 weight:UIFontWeightSemibold];
    tokLbl.textColor = RBThemeTextSecondary();
    [tokLbl setContentHuggingPriority:UILayoutPriorityRequired forAxis:UILayoutConstraintAxisHorizontal];
    [tokLbl setContentCompressionResistancePriority:UILayoutPriorityRequired forAxis:UILayoutConstraintAxisHorizontal];

    UIStackView *topRow = [[UIStackView alloc] initWithArrangedSubviews:@[dot, tLbl, tokLbl]];
    topRow.userInteractionEnabled = NO;
    topRow.axis = UILayoutConstraintAxisHorizontal;
    topRow.alignment = UIStackViewAlignmentCenter;
    topRow.spacing = 7.0;

    UIStackView *rowCol = [[UIStackView alloc] initWithArrangedSubviews:@[topRow]];
    rowCol.translatesAutoresizingMaskIntoConstraints = NO;
    rowCol.userInteractionEnabled = NO;
    rowCol.axis = UILayoutConstraintAxisVertical;
    rowCol.spacing = 4.0;

    NSString *prev = RBCtxStr(item[@"preview"]);
    if (prev.length) {
      UILabel *pLbl = [UILabel new];
      pLbl.userInteractionEnabled = NO;
      pLbl.text = prev;
      pLbl.font = RBThemeFont(12.0, UIFontWeightRegular);
      pLbl.textColor = RBThemeTextSecondary();
      pLbl.numberOfLines = 2;
      [rowCol addArrangedSubview:pLbl];
    }

    [rowBtn addSubview:rowCol];
    [NSLayoutConstraint activateConstraints:@[
      [dot.widthAnchor constraintEqualToConstant:8.0],
      [dot.heightAnchor constraintEqualToConstant:8.0],
      [rowCol.topAnchor constraintEqualToAnchor:rowBtn.topAnchor constant:10.0],
      [rowCol.leadingAnchor constraintEqualToAnchor:rowBtn.leadingAnchor constant:12.0],
      [rowCol.trailingAnchor constraintEqualToAnchor:rowBtn.trailingAnchor constant:-12.0],
      [rowCol.bottomAnchor constraintEqualToAnchor:rowBtn.bottomAnchor constant:-10.0],
    ]];
    [is addArrangedSubview:rowBtn];
    rendered++;
  }
  [self.rootStack addArrangedSubview:itemsCard];
}

- (void)chartModeChanged:(RBSegmentControl *)sender {
  self.chartMode = sender.selectedSegmentIndex;
  [self render];
}

- (void)categorySegmentChanged:(RBSegmentControl *)sender {
  NSArray *cats = @[@"all", @"system", @"tools", @"tool_results", @"conversation"];
  if (sender.selectedSegmentIndex >= 0 && sender.selectedSegmentIndex < (NSInteger)cats.count) {
    self.selectedCategory = cats[sender.selectedSegmentIndex];
    [self render];
  }
}

- (void)itemRowTapped:(UIButton *)sender {
  NSArray *items = RBCtxArr(self.snapshot[@"items"]) ?: @[];
  if (sender.tag < 0 || sender.tag >= (NSInteger)items.count) return;
  NSDictionary *item = RBCtxDict(items[(NSUInteger)sender.tag]);
  if (!item) return;
  NSString *cat = RBCtxStr(item[@"category"]);
  NSString *title = RBCtxStr(item[@"title"]);
  if (!title.length) title = RBCtxCategoryTitle(cat);
  NSString *meta = [NSString stringWithFormat:@"%@ · %@ tokens", RBCtxCategoryTitle(cat), RBContextFormatTokens(RBCtxInt(item[@"tokens"], 0))];
  NSString *body = RBCtxStr(item[@"content"]);
  if (!body.length) body = RBCtxStr(item[@"preview"]);
  [RBContextSheetController showContentViewerFrom:self title:title meta:meta body:body];
}

- (void)confirmCompactTapped {
  if (self.compacting) return;
  __weak typeof(self) weak = self;
  [RBContextSheetController showConfirmFrom:self
                                      title:RBL(@"手动强制压缩上下文？", @"Force Compact Context?")
                                    message:RBL(@"将忽略后端自动压缩阈值与空闲等待时间，立即对此 Bot 执行上下文摘要压缩（原始对话记录会保留）。确定继续吗？",
                                                @"This ignores the backend threshold and idle delay and compacts immediately (original transcript preserved). Continue?")
                               confirmTitle:RBL(@"立即压缩", @"Compact Now")
                                     danger:YES
                                  onConfirm:^{
                                    [weak executeForceCompact];
                                  }];
}

- (void)executeForceCompact {
  if (self.compacting) return;
  NSString *base = RBConnection.shared.serverURL;
  NSString *token = RBConnection.shared.deviceToken;
  if (!base.length || !token.length) return;
  self.compacting = YES;
  self.statusLabel.text = RBL(@"正在强制压缩上下文…", @"Compacting context…");
  [self render];

  NSString *encId = [self.agentId stringByAddingPercentEncodingWithAllowedCharacters:NSCharacterSet.URLPathAllowedCharacterSet] ?: self.agentId;
  NSURL *url = [NSURL URLWithString:[NSString stringWithFormat:@"%@/local/context/%@/compact", base, encId]];
  NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
  req.HTTPMethod = @"POST";
  req.timeoutInterval = 30;
  [req setValue:[@"Bearer " stringByAppendingString:token] forHTTPHeaderField:@"Authorization"];
  [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
  req.HTTPBody = [NSJSONSerialization dataWithJSONObject:@{ @"force": @YES } options:0 error:nil];
  __weak typeof(self) weak = self;
  [[RBHTTPSession() dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
    (void)resp;
    NSDictionary *json = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    dispatch_async(dispatch_get_main_queue(), ^{
      typeof(self) strong = weak;
      if (!strong) return;
      strong.compacting = NO;
      if (err || !RBCtxDict(json)) {
        strong.statusLabel.text = err.localizedDescription ?: RBL(@"压缩失败", @"Compaction failed");
        [strong render];
        return;
      }
      NSDictionary *fresh = RBCtxDict(json[@"snapshot"]);
      strong.statusLabel.text = RBCtxStr(json[@"message"]);
      if (fresh) {
        strong.snapshot = fresh;
        [strong render];
      } else {
        [strong reloadContext];
      }
    });
  }] resume];
}

@end

void RBShowContextForBot(NSString *agentId, NSString *_Nullable agentName, UIViewController *_Nullable presenter) {
  UIViewController *host = presenter ?: RBTopController();
  if (!host) return;
  RBContextViewController *vc = [[RBContextViewController alloc] initWithAgentId:agentId agentName:agentName];
  if (host.navigationController) {
    [host.navigationController pushViewController:vc animated:YES];
  } else {
    UINavigationController *nav = [[UINavigationController alloc] initWithRootViewController:vc];
    vc.navigationItem.leftBarButtonItem = [[UIBarButtonItem alloc]
        initWithBarButtonSystemItem:UIBarButtonSystemItemClose
                             target:vc
                             action:@selector(rbCloseModal)];
    nav.modalPresentationStyle = UIModalPresentationPageSheet;
    [host presentViewController:nav animated:YES completion:nil];
  }
}

@implementation RBContextViewController (RBModalClose)
- (void)rbCloseModal {
  [self dismissViewControllerAnimated:YES completion:nil];
}
@end

#endif
