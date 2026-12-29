const {
  resolveIsPro, getUserPlanType, isSubscriptionExpired, getPlanTier, RENEWAL_GRACE_MS,
} = require('../src/utils/entitlement');
const { SUBSCRIPTION_PLANS } = require('../src/config/constants');

const DAY = 86400000;
const now = Date.now();
const ago = d => new Date(now - d * DAY);
const hence = d => new Date(now + d * DAY);

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const okv = JSON.stringify(got) === JSON.stringify(want);
  okv ? pass++ : fail++;
  console.log(`${okv ? 'PASS' : 'FAIL'}  ${name}${okv ? '' : `  (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`}`);
};
const u = (sub, role = 'user') => ({ role, subscription: sub });

console.log('── still granted (no regression vs old behaviour) ──');
t('monthly, period in future',      resolveIsPro(u({status:'active',plan:'monthly',currentPeriodEnd:hence(10)})), true);
t('yearly, period in future',       resolveIsPro(u({status:'active',plan:'yearly', currentPeriodEnd:hence(200)})), true);
t('lifetime, null period end',      resolveIsPro(u({status:'active',plan:'lifetime',currentPeriodEnd:null})), true);
t('lifetime, period end long past', resolveIsPro(u({status:'active',plan:'lifetime',currentPeriodEnd:ago(900)})), true);
t('active but no period recorded',  resolveIsPro(u({status:'active',plan:'monthly',currentPeriodEnd:null})), true);
t('admin with no subscription',     resolveIsPro(u(undefined,'admin')), true);
t('superadmin, expired sub',        resolveIsPro(u({status:'active',plan:'monthly',currentPeriodEnd:ago(99)},'superadmin')), true);
t('just inside grace window',       resolveIsPro(u({status:'active',plan:'monthly',currentPeriodEnd:ago(2)})), true);

console.log('\n── newly denied (the bug being fixed) ──');
t('monthly, 99 days past end',      resolveIsPro(u({status:'active',plan:'monthly',currentPeriodEnd:ago(99)})), false);
t('yearly, 10 days past end',       resolveIsPro(u({status:'active',plan:'yearly', currentPeriodEnd:ago(10)})), false);
t('just outside grace window',      resolveIsPro(u({status:'active',plan:'monthly',currentPeriodEnd:ago(4)})), false);

console.log('\n── already denied (unchanged) ──');
t('no subscription at all',         resolveIsPro(u(undefined)), false);
t('status free',                    resolveIsPro(u({status:'free',plan:'free'})), false);
t('status expired',                 resolveIsPro(u({status:'expired',plan:'monthly'})), false);
t('active but bogus plan name',     resolveIsPro(u({status:'active',plan:'gold'})), false);

console.log('\n── paid period survives cancel / failed renewal (c7 widening) ──');
// cancelSubscription() promises "access continues until end of billing period",
// and Razorpay can emit subscription.cancelled at REQUEST time, so revoking on
// status alone took away a period the customer had already paid for.
t('cancelled, period still running', resolveIsPro(u({status:'cancelled',plan:'monthly',currentPeriodEnd:hence(10)})), true);
t('cancelled, period elapsed',       resolveIsPro(u({status:'cancelled',plan:'monthly',currentPeriodEnd:ago(10)})),   false);
t('past_due, period still running',  resolveIsPro(u({status:'past_due', plan:'monthly',currentPeriodEnd:hence(5)})),  true);
t('past_due, period elapsed',        resolveIsPro(u({status:'past_due', plan:'monthly',currentPeriodEnd:ago(10)})),   false);

console.log('\n── admin removePro revokes immediately ──');
// admin.controller.js removePro sets plan:"free" + status:"cancelled" +
// currentPeriodEnd:null. The widening must not let that keep Pro alive.
t('removePro shape denies',          resolveIsPro(u({plan:'free',status:'cancelled',currentPeriodEnd:null})), false);
t('removePro shape -> free quota',   getUserPlanType(u({plan:'free',status:'cancelled',currentPeriodEnd:null})), 'free');
// ...but it must still revoke an admin-cancelled LIFETIME user.
t('removePro on ex-lifetime denies', resolveIsPro(u({plan:'free',status:'cancelled',currentPeriodEnd:null})), false);

console.log('\n── fail-open on unparseable data ──');
t('garbage period end',             resolveIsPro(u({status:'active',plan:'monthly',currentPeriodEnd:'not-a-date'})), true);
t('null user',                      resolveIsPro(null), false);

console.log('\n── plan type drives usage limits ──');
t('expired monthly -> free quota',  getUserPlanType(u({status:'active',plan:'monthly',currentPeriodEnd:ago(99)})), 'free');
t('active monthly -> monthly',      getUserPlanType(u({status:'active',plan:'monthly',currentPeriodEnd:hence(9)})), 'monthly');
t('lifetime -> lifetime',           getUserPlanType(u({status:'active',plan:'lifetime'})), 'lifetime');
t('admin -> admin',                 getUserPlanType(u(undefined,'admin')), 'admin');
t('none -> free',                   getUserPlanType(u(undefined)), 'free');

console.log('\n── isSubscriptionExpired directly ──');
t('grace is exactly 3 days',        RENEWAL_GRACE_MS, 3 * DAY);
t('lifetime never expires',         isSubscriptionExpired({plan:'lifetime',currentPeriodEnd:ago(500)}), false);
t('undefined sub not expired',      isSubscriptionExpired(undefined), false);

console.log('\n── usage quota tier (AI 3/50, ATS 2/20) ──');
// checkAiLimit / checkAtsScanLimit used to read subscription.plan raw and
// never check status, so a cancelled or expired customer kept the Pro quota.
const quota = (user) => {
  const t = SUBSCRIPTION_PLANS[getPlanTier(user)];
  return [t.aiRequestsPerDay, t.atsScansPerDay];
};
t('active monthly -> pro quota',    quota(u({status:'active',plan:'monthly',currentPeriodEnd:hence(9)})),  [50, 20]);
t('lifetime -> pro quota',          quota(u({status:'active',plan:'lifetime'})),                            [50, 20]);
t('cancelled in period -> pro',     quota(u({status:'cancelled',plan:'monthly',currentPeriodEnd:hence(9)})),[50, 20]);
t('EXPIRED -> free quota',          quota(u({status:'expired',plan:'monthly',currentPeriodEnd:ago(10)})),   [3, 2]);
t('LAPSED active row -> free quota',quota(u({status:'active',plan:'monthly',currentPeriodEnd:ago(99)})),    [3, 2]);
t('cancelled past period -> free',  quota(u({status:'cancelled',plan:'monthly',currentPeriodEnd:ago(30)})), [3, 2]);
t('never subscribed -> free quota', quota(u({status:'free',plan:'free'})),                                  [3, 2]);
t('admin -> unlimited',             quota(u(undefined,'admin')),                                            [-1, -1]);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
