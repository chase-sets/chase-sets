//! The account's team (Identity's `TeamPage`): what the last write did; Invite someone, folded unless
//! the reader is alone or the invitation was refused, with what each role can do; the people, a card
//! each, with their role and what it lets them do, Change role (folded) and Remove (a dialog that asks
//! first); those removed, with Add back; the invitations still open, with Send again and Cancel; and
//! the past ones, folded. An invitation the last write saved but could not email is named in a warning
//! that points to its Send again. What the reader's own role may not do is not offered, and who may
//! not manage the team is told what is left out for them.
use corten::{form::Within, prelude::*};
use platform::{
    buttons::{outline, primary},
    heading::SubTitle,
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
    },
};

use super::{
    Fold,
    account_frame::{
        AccountHeader, AskFirst, ConfirmDialog, LastWrite, RecordActions, outcome, role_does, role_name, to_account,
    },
    account_home_page::humanized,
    form_fields::{FormBody, FormChoice, FormField, FormFields, FormRefusal, Kind},
    record_card::{RecordCard, RecordList},
};
use crate::{
    addresses::Said,
    api::{AccountAction, Invitation, Membership},
    app::{MEMBERSHIPS_MANAGE, url},
    auth::Viewer,
    clock::Clock,
    team::{Draft, Place, ROLES, TeamInput, TeamScreen, grantable},
    text::{Pilot, TeamMsg},
};

/// Invite's form: a refused invite draws it again.
#[derive(Id, Clone, Copy)]
pub struct InviteFormId;

/// A member's Change role form.
#[derive(Id, Clone, Copy)]
pub struct RoleFormId<'a>(pub &'a str);

/// A member's name: its display name, else its email, else its id (`userLabel`).
fn user_label(m: &Membership) -> &str {
    m.user_display_name.as_deref().or(m.user_primary_email.as_deref()).unwrap_or(&m.user_id)
}

/// What the reader may do with the team: nothing without `memberships.manage`, and nothing to someone
/// whose role is above theirs. Identity refuses the same, so the page does not offer it.
#[derive(Clone, Copy)]
struct May<'a> {
    manage: bool,
    role: &'a str,
}

impl<'a> May<'a> {
    fn of(viewer: &'a Viewer) -> Self {
        May { manage: viewer.actor.can(MEMBERSHIPS_MANAGE), role: &viewer.actor.role_key }
    }

    fn act_on(self, role: &str) -> bool {
        self.manage && (!ROLES.contains(&self.role) || grantable(self.role).contains(&role))
    }
}

/// The page.
#[component(css)]
pub fn TeamPage<'a>(t: TeamMsg, p: Pilot, clock: Clock, viewer: &'a Viewer, screen: &'a TeamScreen) -> impl Render {
    let may = May::of(viewer);
    let unsent = screen.unsent.as_deref().and_then(|id| unsent_words(p, &screen.invitations, id));
    let again = match &screen.said {
        Said::Unconfirmed { attempt, action, target } => Some(
            url::Team {
                place: Place { check: Some(attempt.clone()), action: Some(*action), target: target.clone(), ..Place::default() },
            }
            .href(),
        ),
        _ => None,
    };
    let (people, removed): (Vec<_>, Vec<_>) = screen.memberships.iter().partition(|member| member.status == "active");
    let (pending, past): (Vec<_>, Vec<_>) = screen.invitations.iter().partition(|invitation| invitation.status == "pending");
    let alone = people.len() < 2 && pending.is_empty();
    html! {
        <AccountHeader
            p={p}
            title={t.page_team()}
            description={p.account_pages_team_about()}
            back={to_account(viewer, p)}
        />
        <LastWrite
            p={p}
            outcome={outcome(&screen.said, t, screen.refused)}
            again={again}
            pending={screen.pending.then(|| p.team_pending())}
        />
        if let Some(words) = &unsent {
            <div class={Unsent}>
                <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                    <strong>{p.account_pages_team_unsent()}</strong>
                    <p>{words}</p>
                </Alert>
            </div>
        }
        if may.manage {
            <Fold
                title={p.account_pages_team_invite()}
                note={None}
                open={alone || screen.posted.is_some()}
            >
                <InviteForm
                    p={p}
                    roles={grantable(may.role)}
                    draft={&screen.invite()}
                    held={screen.said.holds(AccountAction::CreateInvitation, None)}
                />
            </Fold>
        }
        if !people.is_empty() {
            <RecordList
                id="team-people"
                title={p.account_pages_team_people()}
                about={(!may.manage).then(|| p.account_pages_team_left_out())}
            >
                for member in &people {
                    <MemberCard
                        p={p}
                        member={member}
                        you={member.user_id == viewer.actor.user_id}
                        only_owner={screen.only_owner(member)}
                        may={may}
                        said={&screen.said}
                    />
                }
            </RecordList>
        }
        if !pending.is_empty() {
            <RecordList id="team-invitations" title={p.account_pages_team_invitations()} about={None}>
                for invitation in &pending {
                    <InvitationCard p={p} clock={clock} invitation={invitation} may={may} said={&screen.said} />
                }
            </RecordList>
        }
        if !removed.is_empty() {
            <RecordList id="team-removed" title={p.account_pages_team_removed()} about={None}>
                for member in &removed {
                    <RemovedCard p={p} member={member} may={may} said={&screen.said} />
                }
            </RecordList>
        }
        if !past.is_empty() {
            let count = p.account_pages_team_past_count(past.len()).to_string();
            <Fold title={p.account_pages_team_past()} note={Some(count.as_str())} open={false}>
                <ul class={Past}>
                    for invitation in &past {
                        <li>
                            <span>{&invitation.email}</span>
                            <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                {past_status(p, &invitation.status)}
                            </span>
                        </li>
                    }
                </ul>
            </Fold>
        }
    }
}

/// What became of an invitation that is no longer open.
fn past_status(p: Pilot, status: &str) -> String {
    let known = match status {
        "accepted" => p.account_pages_team_accepted(),
        "declined" => p.account_pages_team_declined(),
        "cancelled" => p.account_pages_team_cancelled(),
        "expired" => p.account_pages_team_expired(),
        other => return humanized(other).unwrap_or_default(),
    };
    known.to_owned()
}

/// What the warning says of the invitation the last write could not email: its email while it is
/// listed and open, nothing once it is not pending or is past its expiry, and that it will appear
/// below until it is listed.
fn unsent_words(p: Pilot, invitations: &[Invitation], id: &str) -> Option<String> {
    match invitations.iter().find(|invitation| invitation.invitation_id == id) {
        None => Some(p.account_pages_team_unsent_unlisted().to_owned()),
        Some(invitation) if invitation.open() => Some(p.account_pages_team_unsent_about(&invitation.email).to_string()),
        Some(_) => None,
    }
}

/// The `roles` a choice offers, with `chosen` selected.
#[component(css = TeamPage)]
fn RoleChoice<'a, I: Id>(p: Pilot, roles: &'a [&'static str], chosen: &'a str, errors: &'a Within<'a, I>) -> impl Render {
    html! {
        <FormChoice label={p.account_pages_team_role()} name={TeamInput::FIELDS.role_key} auto="off" errors={errors}>
            for role in roles {
                <option value={*role} selected={*role == chosen}>{role_name(p, role)}</option>
            }
        </FormChoice>
    }
}

/// Invite: an email and a role, with what each role can do, off while its last write is unconfirmed.
#[component(css = TeamPage)]
fn InviteForm<'a>(p: Pilot, roles: &'a [&'static str], draft: &'a Draft, held: bool) -> impl Render {
    let f = TeamInput::FIELDS;
    let (i, e) = (&draft.input, draft.errors.within(InviteFormId));
    html! {
        <form id={InviteFormId} method="post" action={url::Team::default()}>
            <input type="hidden" name={f.intent} value="create-invitation">
            {SubmitKey::field(f.attempt)}
            <FormRefusal errors={&draft.errors} />
            <FormBody held={held}>
                <FormFields>
                    <FormField
                        label={p.account_pages_team_email()}
                        name={f.email}
                        value={&i.email}
                        kind={Kind::Email}
                        auto="off"
                        required={true}
                        hint={Some(p.account_pages_team_invite_note())}
                        errors={&e}
                    />
                    <RoleChoice p={p} roles={roles} chosen={&i.role_key} errors={&e} />
                </FormFields>
                <section class={Roles} aria-labelledby="team-roles">
                    <h3 class={SubTitle {}} id="team-roles">{p.account_pages_team_roles()}</h3>
                    <dl>
                        for role in roles {
                            <div>
                                <dt>{role_name(p, role)}</dt>
                                <dd>{role_does(p, role).unwrap_or_default()}</dd>
                            </div>
                        }
                    </dl>
                </section>
                <RecordActions>
                    <button class={primary()} type="submit">{p.account_pages_team_send()}</button>
                </RecordActions>
            </FormBody>
        </form>
    }
}

/// A person on the team: their role, what it lets them do and their email, with Change role and
/// Remove. The `only_owner` has neither until there is another.
#[component(css = TeamPage)]
fn MemberCard<'a>(p: Pilot, member: &'a Membership, you: bool, only_owner: bool, may: May<'a>, said: &'a Said) -> impl Render {
    let f = TeamInput::FIELDS;
    let id = member.membership_id.as_str();
    let name = user_label(member);
    let title = p.account_pages_team_remove_title(name).to_string();
    let text = if you { p.account_pages_team_leave_text() } else { p.account_pages_team_remove_text() };
    let dialog = format!("revoke-member-dialog-{id}");
    let badges = html! {
        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{role_name(p, &member.role_key)}</span>
        if you {
            <span class={Badge { tone: BadgeTone::Info, emphasis: BadgeEmphasis::Soft }}>{p.account_pages_you()}</span>
        }
    };
    html! {
        <RecordCard name={name} retired={false} badges={badges}>
            if let Some(email) = member.user_primary_email.as_deref().filter(|email| *email != name) {
                <p class={Email}>{email}</p>
            }
            if let Some(does) = role_does(p, &member.role_key) {
                <p class={About}>{does}</p>
            }
            if !may.act_on(&member.role_key) {
                {()}
            } else if only_owner {
                <p class={About}>{p.account_pages_team_only_owner()}</p>
            } else {
                <Fold title={p.account_pages_team_change_role()} note={None} open={false}>
                    <form method="post" action={url::Team::default()}>
                        <input type="hidden" name={f.intent} value="change-role">
                        <input type="hidden" name={f.membership_id} value={id}>
                        {SubmitKey::field(f.attempt)}
                        <FormBody held={said.holds(AccountAction::ChangeRole, Some(id))}>
                            <RoleChoice
                                p={p}
                                roles={grantable(may.role)}
                                chosen={&member.role_key}
                                errors={&Within::none(RoleFormId(id))}
                            />
                            <RecordActions>
                                <button class={outline()} type="submit">{p.account_pages_team_save_role()}</button>
                            </RecordActions>
                        </FormBody>
                    </form>
                </Fold>
                <RecordActions>
                    <AskFirst id={&dialog} label={p.account_pages_team_remove()} />
                </RecordActions>
                <ConfirmDialog
                    p={p}
                    id={&dialog}
                    title={&title}
                    text={text}
                    action={url::Team::default()}
                    confirm={p.account_pages_team_remove()}
                    held={said.holds(AccountAction::Revoke, Some(id))}
                >
                    <input type="hidden" name={f.intent} value="revoke">
                    <input type="hidden" name={f.membership_id} value={id}>
                    {SubmitKey::field(f.attempt)}
                </ConfirmDialog>
            }
        </RecordCard>
    }
}

/// Someone who was removed, and Add back.
#[component(css = TeamPage)]
fn RemovedCard<'a>(p: Pilot, member: &'a Membership, may: May<'a>, said: &'a Said) -> impl Render {
    let f = TeamInput::FIELDS;
    let id = member.membership_id.as_str();
    let badge = html! {
        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{role_name(p, &member.role_key)}</span>
    };
    html! {
        <RecordCard name={user_label(member)} retired={true} badges={badge}>
            if may.act_on(&member.role_key) {
                <form method="post" action={url::Team::default()}>
                    <input type="hidden" name={f.intent} value="reinstate">
                    <input type="hidden" name={f.membership_id} value={id}>
                    {SubmitKey::field(f.attempt)}
                    <button class={outline()} type="submit" disabled={said.holds(AccountAction::Reinstate, Some(id))}>
                        {p.account_pages_team_add_back()}
                    </button>
                </form>
            }
        </RecordCard>
    }
}

/// An invitation nobody has answered: its role and how long its link works, with Send again and
/// Cancel. One past its expiry has neither: Identity refuses both, and takes a new invitation to the
/// same email.
#[component(css = TeamPage)]
fn InvitationCard<'a>(p: Pilot, clock: Clock, invitation: &'a Invitation, may: May<'a>, said: &'a Said) -> impl Render {
    let f = TeamInput::FIELDS;
    let id = invitation.invitation_id.as_str();
    let open = invitation.open();
    let title = p.account_pages_team_cancel_title(&invitation.email).to_string();
    let dialog = format!("cancel-invitation-dialog-{id}");
    let (tone, status) = if open {
        (BadgeTone::Info, p.account_pages_team_invited())
    } else {
        (BadgeTone::Warning, p.account_pages_team_expired())
    };
    let badges = html! {
        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
            {role_name(p, &invitation.role_key)}
        </span>
        <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{status}</span>
    };
    html! {
        <RecordCard name={&invitation.email} retired={false} badges={badges}>
            <p class={About}>
                if open {
                    {p.account_pages_team_expires(&clock.recorded_day(&invitation.expires_at))}
                } else {
                    {p.account_pages_team_expired_about()}
                }
            </p>
            if open && may.act_on(&invitation.role_key) {
                <RecordActions>
                    <form method="post" action={url::Team::default()}>
                        <input type="hidden" name={f.intent} value="resend-invitation">
                        <input type="hidden" name={f.invitation_id} value={id}>
                        {SubmitKey::field(f.attempt)}
                        <button
                            class={outline()}
                            type="submit"
                            disabled={said.holds(AccountAction::ResendInvitation, Some(id))}
                        >
                            {p.account_pages_team_send_again()}
                        </button>
                    </form>
                    <AskFirst id={&dialog} label={p.account_pages_team_cancel()} />
                </RecordActions>
                <ConfirmDialog
                    p={p}
                    id={&dialog}
                    title={&title}
                    text={p.account_pages_team_cancel_text()}
                    action={url::Team::default()}
                    confirm={p.account_pages_team_cancel()}
                    held={said.holds(AccountAction::CancelInvitation, Some(id))}
                >
                    <input type="hidden" name={f.intent} value="cancel-invitation">
                    <input type="hidden" name={f.invitation_id} value={id}>
                    {SubmitKey::field(f.attempt)}
                </ConfirmDialog>
            }
        </RecordCard>
    }
}
