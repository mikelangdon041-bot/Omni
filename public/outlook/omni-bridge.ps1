<#
  Omni bridge: lets Claude (claude.ai) use Outlook on this PC.

  claude.ai calls Omni's connector (/api/mcp). Omni puts each request in a
  queue; this script, running in the background while you are signed in to
  Windows, picks it up, does it in classic Outlook, and sends the answer back.
  Outlook is already signed in to your mailbox, so no Microsoft app approval
  is involved.

  What it can do: list calendar events, search mail, read a conversation,
  save drafts, send a draft (drafts only, never a message in one step), and
  create calendar events. It never opens windows. Its log records which tool
  ran and whether it worked, never message content.

  Install (once):
    powershell -ExecutionPolicy Bypass -File omni-bridge.ps1 -Install -Token <code>
  Optional: -Mailbox you@company.com picks the account (default: the first
  Exchange account in Outlook).
  Run in the foreground to watch it:  ... omni-bridge.ps1 -Verbose
  Remove:
    powershell -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\Omni\omni-bridge.ps1" -Uninstall
#>
[CmdletBinding()]
param(
  [switch]$Install,
  [switch]$Uninstall,
  [string]$Token,
  [string]$Mailbox,
  # Optional: a second Outlook account whose LinkedIn job alerts, Slickdeals and
  # Capital One emails are listed (list_cleared_mail) and moved to its Trash.
  [string]$SweepMailbox,
  [string]$Site = 'https://omni-nine-navy.vercel.app',
  # Self-test: run one tool locally and print the JSON, without the queue.
  [string]$Test,
  [string]$TestArgs = '{}'
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Dir = Join-Path $env:LOCALAPPDATA 'Omni'
$ConfigPath = Join-Path $Dir 'bridge.json'
$LogPath = Join-Path $Dir 'bridge.log'
$TaskName = 'Omni Outlook bridge'

function Write-Log([string]$Message) {
  Write-Verbose $Message
  try {
    Add-Content -Path $LogPath -Value ("{0}  {1}" -f (Get-Date -Format s), $Message) -Encoding UTF8
    if ((Get-Item $LogPath).Length -gt 200KB) {
      Get-Content $LogPath | Select-Object -Last 500 | Set-Content $LogPath -Encoding UTF8
    }
  } catch { }
}

# ------------------------------------------------------------------ install
if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName "$TaskName wake" -Confirm:$false -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.CommandLine -like '*omni-bridge.ps1*' -and $_.ProcessId -ne $PID } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Remove-Item $ConfigPath -ErrorAction SilentlyContinue
  Write-Host 'Removed. Claude can no longer reach Outlook on this PC.'
  return
}

if ($Install) {
  if (-not $Token -or $Token.Length -lt 20) { throw 'Paste the whole install line: it carries the -Token code.' }
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  $self = Join-Path $Dir 'omni-bridge.ps1'
  if ($PSCommandPath -ne $self) { Copy-Item -LiteralPath $PSCommandPath -Destination $self -Force }
  $cfg = Invoke-RestMethod -Uri ($Site.TrimEnd('/') + '/api/mcp/bridge-config') -UseBasicParsing
  if (-not $cfg.supabase_url) { throw "Couldn't read the bridge settings from $Site." }
  # A re-install keeps the alert-clearing mailbox unless a new one is given.
  if (-not $SweepMailbox -and (Test-Path $ConfigPath)) {
    try { $SweepMailbox = [string](Get-Content $ConfigPath -Raw | ConvertFrom-Json).sweep_mailbox } catch { }
  }
  @{ token = $Token; supabase_url = $cfg.supabase_url; anon_key = $cfg.anon_key; mailbox = $Mailbox; sweep_mailbox = $SweepMailbox } |
    ConvertTo-Json | Set-Content -Path $ConfigPath -Encoding ASCII

  $ps = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  # conhost --headless: runs with no console window at all.
  $arguments = "--headless `"$ps`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$self`""
  $action = New-ScheduledTaskAction -Execute (Join-Path $env:WINDIR 'System32\conhost.exe') -Argument $arguments
  $user = "$env:USERDOMAIN\$env:USERNAME"
  $logon = New-ScheduledTaskTrigger -AtLogOn -User $user
  # Every 5 minutes: restarts it if it ever stopped (IgnoreNew skips it while running).
  # No WakeToRun here: wake-to-run belongs to the whole task, so this trigger
  # woke the PC every 5 minutes all day (seen 2026-11-28).
  $watch = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $logon, $watch `
    -Settings $settings -Principal $principal -Force | Out-Null

  # The only wake: weekdays 7:35, ahead of the 7:47 run. Same command; the
  # mutex makes it a no-op when the bridge is already running.
  $wake = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday, Tuesday, Wednesday, Thursday, Friday -At '7:35'
  $wakeSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew -WakeToRun -ExecutionTimeLimit ([TimeSpan]::Zero)
  Register-ScheduledTask -TaskName "$TaskName wake" -Action $action -Trigger $wake `
    -Settings $wakeSettings -Principal $principal -Force | Out-Null

  # Modern Standby PCs (Surface) often ignore wake timers, or wake without
  # Wi-Fi (2026-11-28: every 7:40 poll failed DNS). Staying awake while plugged
  # in is the reliable fix; the screen still turns off, battery sleep unchanged.
  & powercfg /change standby-timeout-ac 0 | Out-Null

  Start-ScheduledTask -TaskName $TaskName
  Write-Host 'Installed and running. It starts whenever you sign in to Windows.'
  Write-Host 'While plugged in, this PC no longer goes to sleep (the screen still turns off), so the 7:47 run can reach Outlook.'
  Write-Host 'On battery it sleeps as before, and a weekday 7:35 wake is set as a fallback.'
  Write-Host "Log: $LogPath"
  return
}

# ------------------------------------------------------------------ Outlook
$script:ol = $null
$script:ns = $null
$script:acct = $null
$script:store = $null
$script:cfg = $null

function Get-Outlook {
  if ($script:ol) {
    try { $null = $script:ol.Version; return } catch { $script:ol = $null }
  }
  try {
    $script:ol = [Runtime.InteropServices.Marshal]::GetActiveObject('Outlook.Application')
  } catch {
    # Not running: start it in the background (no window).
    $script:ol = New-Object -ComObject Outlook.Application
  }
  $script:ns = $script:ol.GetNamespace('MAPI')
  $script:acct = $null
  $want = if ($script:cfg) { $script:cfg.mailbox } else { $Mailbox }
  # By index, not foreach: an account that came through PowerShell's pipeline
  # wrapper is silently ignored when assigned to SendUsingAccount.
  for ($i = 1; $i -le $script:ns.Accounts.Count; $i++) {
    $a = $script:ns.Accounts.Item($i)
    if ($want) { if ($a.SmtpAddress -eq $want) { $script:acct = $a; break } }
    elseif ($a.AccountType -eq 0) { $script:acct = $a; break }   # 0 = Exchange
  }
  if (-not $script:acct) {
    if ($want) { throw "Outlook has no account $want" }
    $script:acct = $script:ns.Accounts.Item(1)
  }
  $script:store = $script:acct.DeliveryStore
}

# Outlook sends a new item from its default account (on this PC that can be a
# personal one) unless told otherwise. A plain "$item.SendUsingAccount = $acct"
# is silently dropped from PowerShell; InvokeMember is what actually sets it.
function Set-SendAccount($Item) {
  [void][System.__ComObject].InvokeMember('SendUsingAccount', [Reflection.BindingFlags]::SetProperty, $null, $Item, @($script:acct))
}

function Get-SendAccount($Item) {
  $a = [System.__ComObject].InvokeMember('SendUsingAccount', [Reflection.BindingFlags]::GetProperty, $null, $Item, $null)
  if ($a) { return $a.SmtpAddress }
  return $null
}

function Get-Folder([int]$Kind) { return $script:store.GetDefaultFolder($Kind) }

function Get-ItemById([string]$Id) {
  try { return $script:ns.GetItemFromID($Id, $script:store.StoreID) }
  catch {
    try { return $script:ns.GetItemFromID($Id) } catch { throw 'No item with that id. It may have been moved or deleted.' }
  }
}

function To-Utc($LocalTime) {
  return ([datetime]$LocalTime).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
}

function From-Utc([string]$Iso) {
  $styles = [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal
  return [datetime]::Parse($Iso, [Globalization.CultureInfo]::InvariantCulture, $styles).ToLocalTime()
}

# Outlook's Jet filters want dates in this PC's own short format.
function Jet-Date([datetime]$Local) { return $Local.ToString('g') }

function Smtp-Of($Item) {
  try {
    $a = $Item.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x5D01001F')
    if ($a) { return $a }
  } catch { }
  try {
    if ($Item.SenderEmailType -eq 'EX') {
      $u = $Item.Sender.GetExchangeUser()
      if ($u) { return $u.PrimarySmtpAddress }
    }
  } catch { }
  return $Item.SenderEmailAddress
}

function Recipient-Text($Item, [int]$Type) {
  $out = @()
  foreach ($r in $Item.Recipients) {
    if ($r.Type -ne $Type) { continue }
    $smtp = $null
    try { $smtp = $r.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x39FE001F') } catch { }
    if (-not $smtp) { $smtp = $r.Address }
    if ($r.Name -and $smtp -and $r.Name -ne $smtp) { $out += "$($r.Name) <$smtp>" } else { $out += ($smtp, $r.Name | Where-Object { $_ } | Select-Object -First 1) }
  }
  return ($out -join ', ')
}

function Set-Recipients($Item, $List, [int]$Type) {
  $remove = @()
  for ($i = $Item.Recipients.Count; $i -ge 1; $i--) {
    if ($Item.Recipients.Item($i).Type -eq $Type) { $remove += $i }
  }
  foreach ($i in $remove) { $Item.Recipients.Remove($i) }
  foreach ($p in $List) {
    $r = $Item.Recipients.Add([string]$p.address)
    $r.Type = $Type
  }
}

# Strip the quoted history Outlook keeps under each reply.
function Trim-Quoted([string]$Body) {
  if (-not $Body) { return '' }
  $patterns = @(
    '(?m)^\s*_{20,}\s*$',
    '(?m)^-{2,}\s*Original Message\s*-{2,}',
    '(?m)^\s*From:\s.+\r?\n\s*Sent:\s',
    '(?m)^On .{6,120} wrote:\s*$'
  )
  $cut = $Body.Length
  foreach ($p in $patterns) {
    $m = [regex]::Match($Body, $p)
    if ($m.Success -and $m.Index -gt 0 -and $m.Index -lt $cut) { $cut = $m.Index }
  }
  return $Body.Substring(0, $cut).Trim()
}

$BUSY = @{ 0 = 'free'; 1 = 'tentative'; 2 = 'busy'; 3 = 'out of office'; 4 = 'working elsewhere' }
$RESPONSE = @{ 0 = 'none'; 1 = 'organizer'; 2 = 'tentative'; 3 = 'accepted'; 4 = 'declined'; 5 = 'not responded' }

# ------------------------------------------------------------------ tools
function Tool-ListEvents($a) {
  $start = From-Utc $a.start_utc
  $end = From-Utc $a.end_utc
  $items = (Get-Folder 9).Items
  $items.Sort('[Start]')
  $items.IncludeRecurrences = $true
  $found = $items.Restrict("[Start] < '" + (Jet-Date $end) + "' AND [End] > '" + (Jet-Date $start) + "'")
  $events = @()
  $truncated = $false
  foreach ($e in $found) {
    if ($events.Count -ge 300) { $truncated = $true; break }
    $teams = $null
    try {
      $m = [regex]::Match([string]$e.Body, 'https://teams\.microsoft\.com/l/meetup-join/[^\s>"]+')
      if ($m.Success) { $teams = $m.Value }
    } catch { }
    $events += [ordered]@{
      id = $e.EntryID
      subject = $e.Subject
      start_utc = ([datetime]$e.StartUTC).ToString('yyyy-MM-ddTHH:mm:ssZ')
      end_utc = ([datetime]$e.EndUTC).ToString('yyyy-MM-ddTHH:mm:ssZ')
      all_day = [bool]$e.AllDayEvent
      location = $e.Location
      organizer = $e.Organizer
      is_organizer = ($e.ResponseStatus -eq 1)
      attendees = [math]::Max(0, $e.Recipients.Count - 1)
      response = $RESPONSE[[int]$e.ResponseStatus]
      busy = $BUSY[[int]$e.BusyStatus]
      cancelled = ($e.MeetingStatus -eq 5 -or $e.MeetingStatus -eq 7)
      teams_url = $teams
    }
  }
  return @{ events = $events; truncated = $truncated }
}

$WELL_KNOWN = @{
  'inbox' = 6; 'sent' = 5; 'sent items' = 5; 'sentitems' = 5; 'drafts' = 16; 'draft' = 16
  'deleted' = 3; 'deleted items' = 3; 'deleteditems' = 3; 'trash' = 3
  'junk' = 23; 'junk email' = 23; 'junkemail' = 23; 'outbox' = 4
}

function Find-Folder([string]$Name) {
  $key = $Name.ToLower()
  if ($WELL_KNOWN.ContainsKey($key)) { return Get-Folder $WELL_KNOWN[$key] }
  $root = $script:store.GetRootFolder()
  foreach ($f in $root.Folders) { if ($f.Name -eq $Name) { return $f } }
  foreach ($f in (Get-Folder 6).Folders) { if ($f.Name -eq $Name) { return $f } }
  $names = ($root.Folders | ForEach-Object { $_.Name } | Select-Object -First 30) -join ', '
  throw "No folder called `"$Name`". Top-level folders: $names"
}

function Dasl-Escape([string]$s) { return $s.Replace("'", "''") }

# Outlook-style query -> DASL. Words must all match somewhere; from:/to:/subject:
# narrow a word to that field. "quoted phrases" stay together.
function Query-Filter([string]$Query) {
  $parts = @()
  $tokens = [regex]::Matches($Query, '(\w+:)?("[^"]+"|\S+)')
  foreach ($t in $tokens) {
    $field = $t.Groups[1].Value.TrimEnd(':').ToLower()
    $word = Dasl-Escape ($t.Groups[2].Value.Trim('"'))
    if (-not $word -or $word -in @('AND', 'and')) { continue }
    $like = "LIKE '%$word%'"
    switch ($field) {
      'from' { $parts += "(""urn:schemas:httpmail:fromname"" $like OR ""http://schemas.microsoft.com/mapi/proptag/0x5D01001F"" $like OR ""urn:schemas:httpmail:fromemail"" $like)" }
      'to' { $parts += "(""urn:schemas:httpmail:displayto"" $like OR ""urn:schemas:httpmail:displaycc"" $like)" }
      'subject' { $parts += "(""urn:schemas:httpmail:subject"" $like)" }
      default {
        $parts += "(""urn:schemas:httpmail:subject"" $like OR ""urn:schemas:httpmail:fromname"" $like OR ""http://schemas.microsoft.com/mapi/proptag/0x5D01001F"" $like OR ""urn:schemas:httpmail:displayto"" $like OR ""urn:schemas:httpmail:textdescription"" $like)"
      }
    }
  }
  return ($parts -join ' AND ')
}

function Tool-SearchMail($a) {
  $limit = [int]$a.limit
  if ($limit -lt 1) { $limit = 25 }
  $folders = @()
  if ($a.folder) { $folders += Find-Folder $a.folder }
  else {
    $folders += Get-Folder 6
    $folders += Get-Folder 5
    foreach ($f in $script:store.GetRootFolder().Folders) { if ($f.Name -eq 'Archive') { $folders += $f } }
  }
  $daslParts = @()
  if ($a.query) { $q = Query-Filter $a.query; if ($q) { $daslParts += $q } }
  if ($a.unread_only) { $daslParts += '"urn:schemas:httpmail:read" = 0' }

  $all = @()
  $convOf = @{}
  $oldest = $null
  foreach ($f in $folders) {
    $items = $f.Items
    if ($a.since_utc) { $items = $items.Restrict("[ReceivedTime] >= '" + (Jet-Date (From-Utc $a.since_utc)) + "'") }
    if ($daslParts.Count) { $items = $items.Restrict('@SQL=' + ($daslParts -join ' AND ')) }
    $items.Sort('[ReceivedTime]', $true)
    $n = 0
    $m = $items.GetFirst()
    while ($m -and $n -lt $limit) {
      if ($m.Class -eq 43 -or $m.Class -eq 53 -or $m.Class -eq 54 -or $m.Class -eq 55 -or $m.Class -eq 56 -or $m.Class -eq 57) {
        $preview = ''
        try { $preview = ([string]$m.Body) -replace '\s+', ' ' } catch { }
        if ($preview.Length -gt 240) { $preview = $preview.Substring(0, 240) }
        $atts = 0
        try { $atts = $m.Attachments.Count } catch { }
        $rs = Reply-State $m
        try {
          $convOf[$m.EntryID] = @{ conv = $m.ConversationID; at = [datetime]$m.ReceivedTime }
          if (-not $oldest -or [datetime]$m.ReceivedTime -lt $oldest) { $oldest = [datetime]$m.ReceivedTime }
        } catch { }
        $all += [ordered]@{
          replied = $rs.kind
          replied_utc = $rs.utc
          id = $m.EntryID
          subject = $m.Subject
          from_name = $m.SenderName
          from_email = (Smtp-Of $m)
          received_utc = (To-Utc $m.ReceivedTime)
          unread = [bool]$m.UnRead
          draft = ($m.Class -eq 43 -and -not $m.Sent)
          attachments = $atts
          importance = @('low', 'normal', 'high')[[int]$m.Importance]
          preview = $preview.Trim()
          folder = $f.Name
        }
        $n++
      }
      $m = $items.GetNext()
    }
  }
  $sorted = @($all | Sort-Object { $_.received_utc } -Descending | Select-Object -First $limit)

  # A reply from a phone or another client may not set Outlook's reply flag,
  # so also look for anything you sent later in the same conversation.
  if ($oldest -and $sorted.Count) {
    $latestSent = @{}
    try {
      $sentItems = (Get-Folder 5).Items.Restrict("[SentOn] >= '" + (Jet-Date $oldest) + "'")
      $n = 0
      foreach ($s in $sentItems) {
        if (++$n -gt 2000) { break }
        try {
          $c = $s.ConversationID; $t = [datetime]$s.SentOn
          if (-not $latestSent.ContainsKey($c) -or $latestSent[$c] -lt $t) { $latestSent[$c] = $t }
        } catch { }
      }
    } catch { }
    foreach ($msg in $sorted) {
      if ($msg.replied -or $msg.folder -eq (Get-Folder 5).Name) { continue }
      $info = $convOf[$msg.id]
      if ($info -and $latestSent.ContainsKey($info.conv) -and $latestSent[$info.conv] -gt $info.at) {
        $msg.replied = 'replied'
        $msg.replied_utc = To-Utc $latestSent[$info.conv]
      }
    }
  }
  return @{ messages = $sorted; folders = @($folders | ForEach-Object { $_.Name }) }
}

# What you last did with a message in Outlook: reply, reply all or forward.
function Reply-State($m) {
  $PA = 'http://schemas.microsoft.com/mapi/proptag/'
  try {
    $kind = @{ 102 = 'replied'; 103 = 'replied all'; 104 = 'forwarded' }[[int]$m.PropertyAccessor.GetProperty($PA + '0x10810003')]
    if (-not $kind) { return $null }
    $utc = $null
    # PropertyAccessor returns PT_SYSTIME values in UTC already.
    try { $utc = ([datetime]$m.PropertyAccessor.GetProperty($PA + '0x10820040')).ToString('yyyy-MM-ddTHH:mm:ssZ') } catch { }
    return @{ kind = $kind; utc = $utc }
  } catch { return $null }
}

function Is-FromMe($m) {
  try { if ($m.Parent.Name -eq (Get-Folder 5).Name) { return $true } } catch { }
  try { if ((Smtp-Of $m) -eq $script:acct.SmtpAddress) { return $true } } catch { }
  return $false
}

function Thread-Message($m) {
  $names = @()
  try { foreach ($att in $m.Attachments) { if ($att.Type -ne 6) { $names += $att.FileName } } } catch { }
  $sent = $null
  try { if ($m.SentOn -and ([datetime]$m.SentOn).Year -gt 1601 -and ([datetime]$m.SentOn).Year -lt 4000) { $sent = To-Utc $m.SentOn } } catch { }
  if (-not $sent) { try { $sent = To-Utc $m.ReceivedTime } catch { } }
  if (-not $sent) { try { $sent = To-Utc $m.CreationTime } catch { } }
  return [ordered]@{
    id = $m.EntryID
    from_name = $m.SenderName
    from_email = (Smtp-Of $m)
    from_you = (Is-FromMe $m)
    to = (Recipient-Text $m 1)
    cc = (Recipient-Text $m 2)
    sent_utc = $sent
    attachments = $names
    draft = ($m.Class -eq 43 -and -not $m.Sent)
    body = (Trim-Quoted ([string]$m.Body))
  }
}

function Tool-GetThread($a) {
  $item = Get-ItemById $a.id
  $msgs = @()
  $conv = $null
  try { $conv = $item.GetConversation() } catch { }
  if ($conv) {
    $table = $conv.GetTable()
    $seen = @{}
    while (-not $table.EndOfTable) {
      $row = $table.GetNextRow()
      $eid = $row.Item('EntryID')
      if (-not $eid -or $seen.ContainsKey($eid)) { continue }
      $seen[$eid] = $true
      try {
        $m = Get-ItemById $eid
        if ($m.Class -eq 43 -or ($m.Class -ge 53 -and $m.Class -le 57)) { $msgs += Thread-Message $m }
      } catch { }
      if ($msgs.Count -ge 50) { break }
    }
  }
  if (-not $msgs.Count) { $msgs += Thread-Message $item }
  $sorted = @($msgs | Sort-Object { $_.sent_utc })
  return @{ subject = $item.ConversationTopic; messages = $sorted }
}

function Insert-Html([string]$Existing, [string]$Html) {
  if (-not $Html) { return $Existing }
  $m = [regex]::Match($Existing, '<body[^>]*>', 'IgnoreCase')
  if ($m.Success) { return $Existing.Insert($m.Index + $m.Length, $Html + '<br>') }
  return $Html + '<br>' + $Existing
}

function Tool-CreateDraft($a) {
  if ($a.reply_to_id) {
    $orig = Get-ItemById $a.reply_to_id
    if ($a.reply_all) { $d = $orig.ReplyAll() } else { $d = $orig.Reply() }
    if ($a.html) { $d.HTMLBody = Insert-Html $d.HTMLBody $a.html }
    if ($a.to_set) { Set-Recipients $d $a.to 1 }
    if ($a.cc_set) { Set-Recipients $d $a.cc 2 }
    if ($a.subject) { $d.Subject = $a.subject }
  } else {
    $d = (Get-Folder 16).Items.Add(0)
    Set-SendAccount $d
    Set-Recipients $d $a.to 1
    if ($a.cc_set) { Set-Recipients $d $a.cc 2 }
    $d.Subject = $a.subject
    $d.HTMLBody = '<html><body>' + $a.html + '</body></html>'
  }
  if (-not $a.reply_to_id -or -not (Get-SendAccount $d)) { Set-SendAccount $d }
  $null = $d.Recipients.ResolveAll()
  $d.Save()
  $from = Get-SendAccount $d
  if ($from -and $from -ne $script:acct.SmtpAddress) {
    $d.Delete()
    throw "Outlook would have sent this from $from instead of $($script:acct.SmtpAddress), so the draft was not kept."
  }
  $out = @{ id = $d.EntryID; to = (Recipient-Text $d 1); cc = (Recipient-Text $d 2); subject = $d.Subject; from = $from }
  # The account choice itself is not stored on a saved draft (drafts made by
  # hand in this mailbox carry none either); Exchange stamps it at send time
  # from the mailbox the draft lives in, and send_mail sets it again just
  # before sending. Close releases the item so Outlook isn't left holding it.
  $d.Close(0)
  return $out
}

# Drafts this bridge has already sent. Outlook keeps a just-sent message in
# Drafts, unsent, for a few seconds; without this a repeat sent a second copy.
$script:sentIds = @{}

function Tool-SendMail($a) {
  if ($script:sentIds.ContainsKey($a.draft_id)) { throw 'That draft has already been sent.' }
  $d = Get-ItemById $a.draft_id
  if ($d.Submitted) { throw 'That draft has already been sent.' }
  if ($d.Class -ne 43 -or $d.Sent) { throw 'That item is not an unsent draft. send_mail only sends drafts made with create_draft.' }
  $draftsId = (Get-Folder 16).EntryID
  if ($d.Parent.EntryID -ne $draftsId) { throw 'That message is not in Drafts. send_mail only sends drafts made with create_draft.' }
  if ($d.Recipients.Count -lt 1) { throw 'The draft has no recipients.' }
  $from = Get-SendAccount $d
  if ($from -and $from -ne $script:acct.SmtpAddress) { throw "That draft is set to send from $from, not $($script:acct.SmtpAddress). Not sent." }
  if (-not $from) { Set-SendAccount $d; $d.Save() }
  if ((Get-SendAccount $d) -ne $script:acct.SmtpAddress) { throw "Couldn't set the draft to send from $($script:acct.SmtpAddress). Not sent." }
  if (-not $d.Recipients.ResolveAll()) { throw 'Outlook could not resolve every recipient on the draft.' }
  $out = @{ to = (Recipient-Text $d 1); cc = (Recipient-Text $d 2); subject = $d.Subject }
  $script:sentIds[$a.draft_id] = $true
  $d.Send()
  return $out
}

function Tool-CreateEvent($a) {
  $e = (Get-Folder 9).Items.Add(1)
  $e.Subject = $a.subject
  $e.Start = From-Utc $a.start_utc
  $e.End = From-Utc $a.end_utc
  if ($a.location) { $e.Location = $a.location }
  if ($a.body) { $e.Body = $a.body }
  $e.ReminderSet = $true
  $e.ReminderMinutesBeforeStart = 15
  if ($a.attendees -and @($a.attendees).Count) {
    $e.MeetingStatus = 1
    Set-SendAccount $e
    foreach ($p in $a.attendees) { $r = $e.Recipients.Add([string]$p.address); $r.Type = 1 }
    $null = $e.Recipients.ResolveAll()
    $e.Save()
    $id = $e.EntryID
    $e.Send()
  } else {
    $e.Save()
    $id = $e.EntryID
    $e.Close(0)
  }
  return @{ id = $id }
}

# ------------------------------------------------------------------ cleared mail
# Alert emails in a second mailbox (bridge.json "sweep_mailbox"). Every 15
# minutes each one's jobs, deal or headline is recorded (mcp_bridge_sweep) and
# the email moves to that mailbox's Trash. restore_mail moves one back.
# Only the extracted line is sent, never the body.
$SWEEP_SOURCES = @(
  @{ source = 'linkedin'; filter = '"urn:schemas:httpmail:fromemail" = ''jobalerts-noreply@linkedin.com'' OR "urn:schemas:httpmail:fromemail" = ''jobs-noreply@linkedin.com''' },
  @{ source = 'slickdeals'; filter = '"urn:schemas:httpmail:fromemail" LIKE ''%slickdeals.net''' },
  @{ source = 'capitalone'; filter = '"urn:schemas:httpmail:fromemail" LIKE ''%capitalone%''' }
)
$MSGID = 'http://schemas.microsoft.com/mapi/proptag/0x1035001F'

# Any Outlook account on this PC, by address. '' means the alerts mailbox.
function Get-AccountFor([string]$Mailbox) {
  $want = $Mailbox
  if (-not $want -and $script:cfg) { $want = [string]$script:cfg.sweep_mailbox }
  if (-not $want) { throw 'No mailbox is set up for clearing alerts (sweep_mailbox in bridge.json).' }
  for ($i = 1; $i -le $script:ns.Accounts.Count; $i++) {
    $a = $script:ns.Accounts.Item($i)
    if ($a.SmtpAddress -eq $want) { return $a }
  }
  throw "Outlook on this PC has no account $want."
}
function Get-StoreFor([string]$Mailbox) { return (Get-AccountFor $Mailbox).DeliveryStore }
function Get-SweepStore { return Get-StoreFor '' }

# Every account in Outlook: the mailboxes the sender scan covers.
function Get-AllMailboxes {
  $out = @()
  for ($i = 1; $i -le $script:ns.Accounts.Count; $i++) { $out += [string]$script:ns.Accounts.Item($i).SmtpAddress }
  return $out
}

# DASL for "from this sender": an address, or '@domain' for the whole domain.
# Exchange senders carry their SMTP address in PR_SENDER_SMTP_ADDRESS only.
function Sender-Filter([string]$From) {
  $s = Dasl-Escape $From.ToLower()
  $smtp = '"http://schemas.microsoft.com/mapi/proptag/0x5D01001F"'
  if ($s.StartsWith('@')) {
    return "(""urn:schemas:httpmail:fromemail"" LIKE '%$s' OR $smtp LIKE '%$s')"
  }
  return "(""urn:schemas:httpmail:fromemail"" = '$s' OR $smtp = '$s')"
}

# The readable text of an email, for summarizing: quoted history and link
# targets removed, capped.
function Body-Text($m) {
  $t = [string]$m.Body
  $t = [regex]::Replace($t, '<https?://[^>]*>', '')
  $t = [regex]::Replace($t, '[\u034F\u200B-\u200D\u00AD\uFEFF]', '')
  $t = [regex]::Replace($t, '[ \t]+', ' ')
  $t = [regex]::Replace($t, '(\r?\n\s*){3,}', "`n`n")
  $t = Trim-Quoted $t
  if ($t.Length -gt 14000) { $t = $t.Substring(0, 14000) }
  return $t
}

# Omni summarizes with Claude; the bridge authenticates with its own token.
function Get-Summary($m, [string]$Mode = '') {
  $body = @{ subject = [string]$m.Subject; from = [string]$m.SenderName; text = (Body-Text $m); mode = $Mode } | ConvertTo-Json -Compress
  $r = Invoke-RestMethod -Method Post -Uri ($Site.TrimEnd('/') + '/api/mcp/bridge/summarize') -Headers @{ Authorization = "Bearer $($script:cfg.token)" } `
    -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 90 -UseBasicParsing
  if (-not $r.summary) { throw 'no summary came back' }
  return [string]$r.summary
}

# How to unsubscribe from the sender of $m: the List-Unsubscribe header first
# (RFC 8058 one-click, a link, or a mailto), else an unsubscribe link in the body.
$PR_TRANSPORT_HEADERS = 'http://schemas.microsoft.com/mapi/proptag/0x007D001F'
function Unsub-Info($m) {
  $h = ''
  try { $h = [string]$m.PropertyAccessor.GetProperty($PR_TRANSPORT_HEADERS) } catch { }
  $lu = [regex]::Match($h, '(?im)^List-Unsubscribe:\s*(.+(?:\r?\n[ \t].+)*)').Groups[1].Value -replace '\s+', ' '
  $url = ([regex]::Matches($lu, '<(https://[^>]+)>') | Select-Object -First 1 | ForEach-Object { $_.Groups[1].Value })
  $mailto = ([regex]::Matches($lu, '<(mailto:[^>]+)>') | Select-Object -First 1 | ForEach-Object { $_.Groups[1].Value })
  $oneClick = $h -match '(?im)^List-Unsubscribe-Post:\s*List-Unsubscribe=One-Click'
  if ($url -and $oneClick) { return @{ kind = 'one-click'; url = $url; mailto = [string]$mailto } }
  if ($url) { return @{ kind = 'link'; url = $url; mailto = [string]$mailto } }
  if ($mailto) { return @{ kind = 'mailto'; url = ''; mailto = $mailto } }
  $html = ''
  try { $html = [string]$m.HTMLBody } catch { }
  foreach ($a in [regex]::Matches($html, '(?is)<a\b[^>]*href\s*=\s*["''](https://[^"'']+)["''][^>]*>(.{0,300}?)</a>')) {
    $href = [System.Net.WebUtility]::HtmlDecode($a.Groups[1].Value)
    $text = [regex]::Replace($a.Groups[2].Value, '<[^>]+>', ' ')
    if ($text -match '(?i)unsubscribe|opt[\s-]?out|email preferences|manage (your )?(email|subscription|preferences)' -or $href -match '(?i)unsubscribe|optout|opt-out') {
      return @{ kind = 'link'; url = $href; mailto = '' }
    }
  }
  return @{ kind = 'none'; url = ''; mailto = '' }
}

# LinkedIn jobs: open each new job's page from this PC (LinkedIn serves the
# public page to a home connection) and have Omni pull out the disease area,
# pay, location and company. Up to 10 per sweep.
function Invoke-JobEnrich {
  $todo = @((Invoke-Rpc 'mcp_bridge_jobs_todo' @{ p_token = $script:cfg.token; p_limit = 10 }) | ForEach-Object { $_ })
  $done = 0
  foreach ($j in $todo) {
    if (-not $j -or -not $j.url) { continue }
    $text = ''
    try {
      $page = (Invoke-WebRequest -Uri ([string]$j.url) -UseBasicParsing -TimeoutSec 20 -UserAgent 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36').Content
      $parts = @()
      foreach ($rx in '(?s)<div[^>]*show-more-less-html__markup[^>]*>(.*?)</div>', '(?s)<ul[^>]*description__job-criteria-list[^>]*>(.*?)</ul>', '(?s)<span[^>]*topcard__flavor--bullet[^>]*>(.*?)</span>', '(?s)<div[^>]*compensation[^>]*>(.*?)</div>') {
        foreach ($mm in [regex]::Matches($page, $rx)) { $parts += $mm.Groups[1].Value }
      }
      if (-not $parts.Count) { $parts = @([regex]::Replace($page, '(?s)<script.*?</script>|<style.*?</style>', '')) }
      $text = [System.Net.WebUtility]::HtmlDecode(([regex]::Replace(($parts -join "`n"), '<[^>]+>', ' '))) -replace '[ \t]+', ' ' -replace '(\s*\n\s*)+', "`n"
      if ($text.Length -gt 14000) { $text = $text.Substring(0, 14000) }
    } catch { }
    try {
      $body = @{ id = [string]$j.id; text = $text } | ConvertTo-Json -Compress
      $null = Invoke-RestMethod -Method Post -Uri ($Site.TrimEnd('/') + '/api/mcp/bridge/enrich-job') -Headers @{ Authorization = "Bearer $($script:cfg.token)" } `
        -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 60 -UseBasicParsing
      $done++
    } catch { Write-Log "jobs: enrich failed: $($_.Exception.Message)"; break }
    Start-Sleep -Seconds 2
  }
  if ($done) { Write-Log "jobs: $done enriched" }
}
# Daily: who emailed each mailbox in the last 30 days (Inbox and Trash), how
# often, and how to unsubscribe from each.
function Invoke-SenderScan {
  $since = Jet-Date ((Get-Date).AddDays(-30))
  foreach ($mb in (Get-AllMailboxes)) {
    try {
      $store = Get-StoreFor $mb
      $by = @{}
      foreach ($kind in 6, 3) {
        $f = $null
        try { $f = $store.GetDefaultFolder($kind) } catch { continue }
        $items = $f.Items.Restrict("[ReceivedTime] >= '$since'")
        foreach ($m in $items) {
          if ($m.Class -ne 43) { continue }
          $s = ''
          try { $s = [string](Smtp-Of $m) } catch { }
          if (-not $s -or $s -notmatch '@' -or $s -eq $mb) { continue }
          $s = $s.ToLower()
          $t = [datetime]$m.ReceivedTime
          if (-not $by.ContainsKey($s)) { $by[$s] = @{ count = 0; deleted = 0; unread = 0; newest = $m; at = $t } }
          $e = $by[$s]; $e.count++
          if ($kind -eq 3) { $e.deleted++ } elseif ($m.UnRead) { $e.unread++ }
          if ($t -gt $e.at) { $e.at = $t; $e.newest = $m }
        }
      }
      $rows = @()
      foreach ($k in $by.Keys) {
        $e = $by[$k]
        $u = Unsub-Info $e.newest
        $rows += @{ sender = $k; name = [string]$e.newest.SenderName; count = $e.count; deleted = $e.deleted; unread = $e.unread; last_received = To-Utc $e.at
                    subject = (Clean-Line ([string]$e.newest.Subject)); kind = $u.kind; url = $u.url; mailto = $u.mailto }
      }
      $null = Invoke-Rpc 'mcp_bridge_senders' @{ p_token = $script:cfg.token; p_mailbox = $mb; p_rows = $rows }
      Write-Log "scan: $mb, $($rows.Count) senders"
    } catch { Write-Log "scan failed for one mailbox: $($_.Exception.Message)" }
  }
}

# For the morning brief, found in the background across every mailbox and
# kept in mail_flags, so the brief's mail_checks call answers at once:
# payment problems (each candidate confirmed by Claude through Omni, since
# offers' fine print says "past due" too) and emails no one has answered.
$PAYMENT_PHRASES = @('payment failed', 'payment was declined', 'card was declined', 'payment declined', 'was declined',
  'unable to process your payment', 'could not process your payment', 'payment could not be processed', 'past due',
  'overdue', 'missed payment', 'payment was returned', 'returned payment', 'insufficient funds',
  'autopay failed', 'automatic payment failed', 'autopay was unsuccessful', 'payment unsuccessful', 'payment was unsuccessful',
  'update your payment method', 'payment method was declined', 'failed payment')

function Test-PaymentProblem($m) {
  $body = @{ subject = [string]$m.Subject; from = [string]$m.SenderName; text = ((Body-Text $m) -replace '^(.{0,4000}).*$', '$1') } | ConvertTo-Json -Compress
  return Invoke-RestMethod -Method Post -Uri ($Site.TrimEnd('/') + '/api/mcp/bridge/check-payment') -Headers @{ Authorization = "Bearer $($script:cfg.token)" } `
    -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 60 -UseBasicParsing
}

# Emails that arrived since the last pass. Phrases are looked for in the
# subject and the top of the email only: legal footers are where offers say
# "past due".
function Invoke-PaymentCheck {
  $since = (Get-Date).AddDays(-3)
  try { if (Test-Path $PaymentStamp) { $since = [datetime]::Parse((Get-Content $PaymentStamp -Raw).Trim()).AddMinutes(-30) } } catch { }
  $started = Get-Date
  $flags = @()
  foreach ($mb in (Get-AllMailboxes)) {
    try {
      $store = Get-StoreFor $mb
      foreach ($kind in 6, 3) {
        $f = $null
        try { $f = $store.GetDefaultFolder($kind) } catch { continue }
        foreach ($m in $f.Items.Restrict("[ReceivedTime] >= '" + (Jet-Date $since) + "'")) {
          if ($m.Class -ne 43) { continue }
          $top = ([string]$m.Subject + ' ' + ((Body-Text $m) -replace '^(.{0,1500}).*$', '$1')).ToLower() -replace '\s+', ' '
          if (-not ($PAYMENT_PHRASES | Where-Object { $top.Contains($_) })) { continue }
          try {
            $v = Test-PaymentProblem $m
            if ($v.problem) {
              $mid = ''
              try { $mid = [string]$m.PropertyAccessor.GetProperty($MSGID) } catch { }
              $flags += @{ mailbox = $mb; item_key = $(if ($mid) { $mid } else { $m.EntryID }); title = [string]$m.Subject
                detail = [string]$v.note; who = [string]$m.SenderName; at = (To-Utc $m.ReceivedTime); entry_id = $m.EntryID }
            }
          } catch { Write-Log "payment check: one email not checked: $($_.Exception.Message)"; return }   # retry the window next pass
        }
      }
    } catch { }
  }
  if ($flags.Count) {
    $null = Invoke-Rpc 'mcp_bridge_flags' @{ p_token = $script:cfg.token; p_kind = 'payment'; p_rows = $flags; p_replace = $false }
    Write-Log "payment check: $($flags.Count) problem(s) flagged"
  }
  Set-Content $PaymentStamp ($started.ToString('o')) -Encoding ASCII
}

# Daily: emails sent 3 to 21 days ago with nothing back from anyone since.
function Invoke-WaitingCheck {
  $from = Jet-Date ((Get-Date).AddDays(-21)); $until = Jet-Date ((Get-Date).AddDays(-3))
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $rows = @()
  foreach ($mb in (Get-AllMailboxes)) {
    if ($script:cfg.sweep_mailbox -and $mb -eq $script:cfg.sweep_mailbox) { continue }   # the alerts mailbox: nothing to chase
    try {
      $store = Get-StoreFor $mb
      $sentF = $store.GetDefaultFolder(5)
      $sent = $sentF.Items.Restrict("[SentOn] >= '$from' AND [SentOn] <= '$until'")
      $sent.Sort('[SentOn]', $true)
      $n = 0
      $m = $sent.GetFirst()
      while ($m -and $n -lt 80 -and $sw.Elapsed.TotalSeconds -lt 150) {
        $n++
        if ($m.Class -eq 43) {
          $to = Recipient-Text $m 1
          $sentAt = [datetime]$m.SentOn
          $answered = $false
          try {
            $table = $m.GetConversation().GetTable()
            while (-not $table.EndOfTable) {
              $row = $table.GetNextRow()
              $x = $null
              try { $x = $script:ns.GetItemFromID($row.Item('EntryID')) } catch { continue }
              if ($x.Class -ne 43 -or $x.Parent.EntryID -eq $sentF.EntryID) { continue }
              $got = $null
              try { $got = [datetime]$x.ReceivedTime } catch { continue }
              if ($got -gt $sentAt -and (Smtp-Of $x) -ne $mb) { $answered = $true; break }
            }
          } catch { }
          if (-not $answered -and $to) {
            $mid = ''
            try { $mid = [string]$m.PropertyAccessor.GetProperty($MSGID) } catch { }
            $rows += @{ mailbox = $mb; item_key = $(if ($mid) { $mid } else { $m.EntryID }); title = [string]$m.Subject
              detail = "$([int]((Get-Date) - $sentAt).TotalDays) days"; who = $to; at = (To-Utc $sentAt); entry_id = $m.EntryID }
          }
        }
        $m = $sent.GetNext()
      }
    } catch { Write-Log "waiting check failed for one mailbox: $($_.Exception.Message)" }
  }
  $null = Invoke-Rpc 'mcp_bridge_flags' @{ p_token = $script:cfg.token; p_kind = 'waiting'; p_rows = $rows; p_replace = $true }
  Write-Log "waiting check: $($rows.Count) unanswered"
}

# Travel: keep the calendar to the flights actually booked. The last 60 days
# of airline and agency email plus the calendar's flight events go to Omni,
# where Claude works out what is booked now; the answer says which events to
# add (now) and remove (once the user has approved clean-up).
$TRAVEL_FROM = '"urn:schemas:httpmail:fromemail" LIKE ''%delta.com'' OR "urn:schemas:httpmail:fromemail" LIKE ''%egencia.com'' OR "urn:schemas:httpmail:fromemail" LIKE ''%united.com'' OR "urn:schemas:httpmail:fromemail" LIKE ''%aa.com'' OR "urn:schemas:httpmail:fromemail" LIKE ''%alaskaair.com'' OR "urn:schemas:httpmail:fromemail" LIKE ''%southwest.com'' OR "urn:schemas:httpmail:fromemail" LIKE ''%jetblue.com'''
$FLIGHT_EVENT = '(?i)\bflight\b|air ?lines?\s+\d{2,4}|\b(DL|UA|AA|AS|WN|B6)\s?\d{2,4}\b|departs \d'
$OMNI_TRAVEL_TAG = 'Kept up to date by Omni from your travel emails.'

function New-TravelEmails([datetime]$Since) {
  $n = 0
  foreach ($mb in (Get-AllMailboxes)) {
    try { $n += (Get-StoreFor $mb).GetDefaultFolder(6).Items.Restrict("[ReceivedTime] >= '" + (Jet-Date $Since) + "'").Restrict('@SQL=' + $TRAVEL_FROM).Count } catch { }
  }
  return $n
}

function Invoke-TravelSync {
  $emails = @()
  $since = Jet-Date ((Get-Date).AddDays(-60))
  foreach ($mb in (Get-AllMailboxes)) {
    try {
      $store = Get-StoreFor $mb
      foreach ($kind in 6, 3) {
        foreach ($m in $store.GetDefaultFolder($kind).Items.Restrict("[ReceivedTime] >= '$since'").Restrict('@SQL=' + $TRAVEL_FROM)) {
          if ($m.Class -ne 43 -and ($m.Class -lt 53 -or $m.Class -gt 57)) { continue }
          if ([string]$m.Subject -match '(?i)upgraded seat|feedback|opinion counts|price has dropped|look forward to|receipts are now available') { continue }
          $emails += @{ received = (To-Utc $m.ReceivedTime); from = [string]$m.SenderEmailAddress; subject = [string]$m.Subject
                        text = ((Body-Text $m) -replace '^(.{0,2500}).*$', '$1') }
        }
      }
    } catch { }
  }
  $emails = @($emails | Sort-Object { $_.received })
  if (-not $emails.Count) { Write-Log 'travel: no travel email in 60 days'; return }

  # The work calendar (the default account's): flight-looking events from today.
  $cal = (Get-Folder 9).Items
  $cal.Sort('[Start]'); $cal.IncludeRecurrences = $false
  $events = @()
  foreach ($e in $cal.Restrict("[Start] >= '" + (Jet-Date (Get-Date).Date) + "' AND [Start] <= '" + (Jet-Date (Get-Date).AddDays(330)) + "'")) {
    $s = [string]$e.Subject
    if ("$s $([string]$e.Location)" -notmatch $FLIGHT_EVENT) { continue }
    if ($s -match '(?i)hotel|hertz|avis|enterprise|national car|residence inn|marriott|hilton|hyatt') { continue }
    $body = ''
    try { $body = [string]$e.Body } catch { }
    $events += @{ id = $e.EntryID; subject = $s; start_utc = ([datetime]$e.StartUTC).ToString('yyyy-MM-ddTHH:mm:ssZ'); end_utc = ([datetime]$e.EndUTC).ToString('yyyy-MM-ddTHH:mm:ssZ')
                  location = [string]$e.Location; organizer = [string]$e.Organizer; omni = $body.Contains($OMNI_TRAVEL_TAG) }
  }

  $payload = @{ emails = $emails; events = $events } | ConvertTo-Json -Depth 5 -Compress
  $plan = Invoke-RestMethod -Method Post -Uri ($Site.TrimEnd('/') + '/api/mcp/bridge/travel-plan') -Headers @{ Authorization = "Bearer $($script:cfg.token)" } `
    -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($payload)) -TimeoutSec 300 -UseBasicParsing

  $added = 0
  foreach ($c in @($plan.creates | ForEach-Object { $_ })) {
    if (-not $c) { continue }
    try {
      $appt = (Get-Folder 9).Items.Add(1)
      $appt.Subject = [string]$c.subject
      $appt.StartUTC = [datetime]::Parse([string]$c.start_utc, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal)
      $appt.EndUTC = [datetime]::Parse([string]$c.end_utc, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal)
      $appt.Location = [string]$c.location
      $appt.Body = [string]$c.body
      $appt.BusyStatus = 3
      $appt.ReminderSet = $true
      $appt.ReminderMinutesBeforeStart = 180
      $appt.Save()
      $added++
    } catch { Write-Log "travel: couldn't add one flight: $($_.Exception.Message)" }
  }
  $removed = (Remove-CalendarEvents @($plan.removes | ForEach-Object { $_ }))
  Write-Log "travel: $($emails.Count) emails, $($events.Count) flight events; booked $($plan.flights), added $added, removed $removed, waiting for approval $($plan.proposed)"
}

# Calendar events by id to Deleted Items (Delete on an invite sends no reply).
function Remove-CalendarEvents($Ids) {
  $n = 0
  foreach ($id in $Ids) {
    if (-not $id) { continue }
    try { $e = $script:ns.GetItemFromID([string]$id); if ($e.Class -eq 26) { $e.Delete(); $n++ } } catch { }
  }
  return $n
}

function Tool-TravelRemove($a) {
  return @{ removed = (Remove-CalendarEvents @($a.ids | ForEach-Object { $_ })) }
}

# Unsubscribe by email: Omni checked $a.to against the sender's own
# List-Unsubscribe mailto before asking. Sends at once, from that mailbox.
function Tool-SendUnsubMail($a) {
  $to = [string]$a.to
  if ($to -notmatch '^[^@\s]+@[^@\s]+$') { throw 'Not an email address.' }
  $acct = Get-AccountFor ([string]$a.mailbox)
  $mail = $script:ol.CreateItem(0)
  [void][System.__ComObject].InvokeMember('SendUsingAccount', [Reflection.BindingFlags]::SetProperty, $null, $mail, @($acct))
  $mail.To = $to
  $mail.Subject = if ($a.subject) { [string]$a.subject } else { 'unsubscribe' }
  $mail.Body = if ($a.body) { [string]$a.body } else { 'unsubscribe' }
  $mail.Send()
  return @{ sent = $true }
}

function Clean-Line([string]$s) { return ($s -replace '[\u034F\u200B-\u200D\u00AD\uFEFF]', '' -replace '\s+', ' ').Trim() }
function Subject-Item($m) {
  $s = Clean-Line $m.Subject
  return @{ item_key = 'subject:' + $s.ToLower(); title = $s; detail = ''; extra = ''; url = '' }
}

# One entry per job card: "Title [link]" then "Company - Location", then pay.
function Parse-LinkedIn($m) {
  $t = [string]$m.Body
  $t = [regex]::Replace($t, '<https?://www\.linkedin\.com/comm/jobs/view/(\d+)[^>]*>', ' [JOB $1] ')
  $t = [regex]::Replace($t, '<https?://[^>]*>', ' ')
  $lines = @($t -split '\r?\n' | ForEach-Object { Clean-Line $_ } | Where-Object { $_ })
  $jobs = @(); $seen = @{}
  for ($i = 0; $i -lt $lines.Count; $i++) {
    $mm = [regex]::Match($lines[$i], '^(.*?)\s*\[JOB (\d+)\]$')
    if (-not $mm.Success) { continue }
    $title = $mm.Groups[1].Value.Trim()
    $id = $mm.Groups[2].Value
    if (-not $title -or $title -match '\[JOB' -or $title -match '^(View job|(New )?jobs similar to|Explore new jobs)' -or $seen.ContainsKey($id)) { continue }
    $seen[$id] = $true
    $detail = ''; $extra = ''
    if ($i + 1 -lt $lines.Count -and $lines[$i + 1] -match ' \u00B7 ') { $detail = $lines[$i + 1] -replace ' \u00B7 ', ' - ' }
    if ($i + 2 -lt $lines.Count -and $lines[$i + 2] -match '^\$[\d,.]+K?') { $extra = $lines[$i + 2] }
    $jobs += @{ item_key = $id; title = $title; detail = $detail; extra = $extra; url = "https://www.linkedin.com/jobs/view/$id/" }
  }
  # LinkedIn's recommended jobs (jobs-noreply). As HTML each card is Title, "Company - Place", then the
  # card's link on its own line; as plain text Title, Company, Place, then "View job: <url>".
  for ($i = 2; $i -lt $lines.Count; $i++) {
    $mm = [regex]::Match($lines[$i], '^(?:View job:?\s*)?(?:\S*/jobs/view/|\[JOB )(\d+)', 'IgnoreCase')
    if (-not $mm.Success) { continue }
    $id = $mm.Groups[1].Value
    if ($seen.ContainsKey($id)) { continue }
    $dot = $lines[$i - 1] -match ' \u00B7 '
    if ($dot) { $title = $lines[$i - 2]; $detail = $lines[$i - 1] -replace ' \u00B7 ', ' - ' }
    elseif ($i -ge 3) { $title = $lines[$i - 3]; $detail = (@($lines[$i - 2], $lines[$i - 1]) | Where-Object { $_ }) -join ' - ' }
    else { continue }
    if (-not $title -or $title -match '^(https?:|-{3,}|View |\[JOB )' -or $title -match ' \u00B7 ') { continue }
    $seen[$id] = $true
    $jobs += @{ item_key = $id; title = $title; detail = $detail; extra = ''; url = "https://www.linkedin.com/jobs/view/$id/" }
  }
  if (-not $jobs.Count) { $jobs += Subject-Item $m }
  return $jobs
}

# The deal is the subject; the alert it matched is in the first line.
function Parse-Slickdeals($m) {
  $it = Subject-Item $m
  $mm = [regex]::Match([string]$m.Body, 'matches your alert for [\u201C"]([^\u201D"]{1,120})[\u201D"]')
  if ($mm.Success) { $it.detail = 'Alert: ' + $mm.Groups[1].Value }
  return @($it)
}

function Parse-Alert($Source, $m) {
  switch ($Source) {
    'linkedin' { return @(Parse-LinkedIn $m) }
    'slickdeals' { return @(Parse-Slickdeals $m) }
    default { return @(Subject-Item $m) }
  }
}

# Preview what a sweep would record, moving nothing (for -Test).
function Tool-SweepPreview($a) {
  $inbox = (Get-SweepStore).GetDefaultFolder(6)
  $out = @()
  foreach ($src in $SWEEP_SOURCES) {
    foreach ($m in $inbox.Items.Restrict('@SQL=' + $src.filter)) {
      foreach ($it in (Parse-Alert $src.source $m)) { $it.source = $src.source; $it.received = To-Utc $m.ReceivedTime; $out += $it }
    }
  }
  return @{ items = $out }
}

function Tool-RestoreMail($a) {
  $store = Get-StoreFor ([string]$a.mailbox)
  $inbox = $store.GetDefaultFolder(6)
  $trash = $store.GetDefaultFolder(3)
  $m = $null
  try { $m = $script:ns.GetItemFromID([string]$a.entry_id, $store.StoreID) } catch { }
  if ($m) {
    $where = $m.Parent.EntryID
    if ($where -eq $inbox.EntryID) { return @{ restored = $true; already = $true } }
    if ($where -ne $trash.EntryID) { $m = $null }
  }
  if (-not $m -and $a.message_id) {
    # The Outlook id can change once Gmail syncs a move; the Message-ID does not.
    $q = '@SQL="' + $MSGID + '" = ''' + (Dasl-Escape ([string]$a.message_id)) + ''''
    if ($inbox.Items.Restrict($q).Count) { return @{ restored = $true; already = $true } }
    $m = $trash.Items.Restrict($q).GetFirst()
  }
  if (-not $m) { throw 'That email is no longer in Trash or Deleted Items; it was emptied after 30 days.' }
  $mid = [string]$a.message_id
  if (-not $mid) { try { $mid = [string]$m.PropertyAccessor.GetProperty($MSGID) } catch { } }
  Add-Kept $mid
  $null = $m.Move($inbox)
  return @{ restored = $true; already = $false }
}

# Emails brought back to the Inbox stay there: the sweep skips their Message-IDs.
$KeptPath = Join-Path $Dir 'sweep-kept.json'
function Get-Kept {
  $h = @{}
  if (Test-Path $KeptPath) { try { foreach ($k in @(Get-Content $KeptPath -Raw | ConvertFrom-Json)) { if ($k) { $h[[string]$k] = $true } } } catch { } }
  return $h
}
function Add-Kept([string]$Mid) {
  if (-not $Mid) { return }
  $h = Get-Kept
  $h[$Mid] = $true
  ConvertTo-Json -InputObject @($h.Keys) | Set-Content $KeptPath -Encoding UTF8
}

# Search every mailbox on this PC for one email: Inbox, Sent, Archive, Deleted
# Items / Trash and Junk / Spam, newest first, so "did it come, or was it
# removed?" has one answer. Subject, sender and recipients everywhere; the body
# too on the work (Exchange) mailbox, where that is fast. skip = Gmail accounts
# Omni searches itself.
function Find-Filter([string]$Query, [bool]$Body) {
  $parts = @()
  foreach ($t in [regex]::Matches($Query, '(\w+:)?("[^"]+"|\S+)')) {
    $field = $t.Groups[1].Value.TrimEnd(':').ToLower()
    $word = Dasl-Escape ($t.Groups[2].Value.Trim('"'))
    if (-not $word -or $word -in @('AND', 'and')) { continue }
    $like = "LIKE '%$word%'"
    $from = "(""urn:schemas:httpmail:fromname"" $like OR ""http://schemas.microsoft.com/mapi/proptag/0x5D01001F"" $like OR ""urn:schemas:httpmail:fromemail"" $like)"
    switch ($field) {
      'from' { $parts += $from }
      'to' { $parts += "(""urn:schemas:httpmail:displayto"" $like OR ""urn:schemas:httpmail:displaycc"" $like)" }
      'subject' { $parts += "(""urn:schemas:httpmail:subject"" $like)" }
      default {
        $any = "(""urn:schemas:httpmail:subject"" $like OR ""urn:schemas:httpmail:fromname"" $like OR ""http://schemas.microsoft.com/mapi/proptag/0x5D01001F"" $like OR ""urn:schemas:httpmail:fromemail"" $like OR ""urn:schemas:httpmail:displayto"" $like"
        if ($Body) { $any += " OR ""urn:schemas:httpmail:textdescription"" $like" }
        $parts += $any + ')'
      }
    }
  }
  return ($parts -join ' AND ')
}
function Tool-FindMail($a) {
  $query = ([string]$a.query).Trim()
  if (-not $query) { throw 'Type something to search for.' }
  $per = [int]$a.limit; if ($per -lt 1 -or $per -gt 40) { $per = 15 }
  $skip = @($a.skip | ForEach-Object { ([string]$_).ToLower() })
  $out = @()
  for ($i = 1; $i -le $script:ns.Accounts.Count; $i++) {
    $acct = $script:ns.Accounts.Item($i)
    $mb = [string]$acct.SmtpAddress
    if ($skip -contains $mb.ToLower()) { continue }
    $store = $acct.DeliveryStore
    $filter = Find-Filter $query ($acct.AccountType -eq 0)
    if (-not $filter) { continue }
    $folders = @()
    foreach ($k in @(@(6, 'inbox'), @(5, 'sent'), @(3, 'deleted'), @(23, 'junk'))) { try { $folders += , @($store.GetDefaultFolder($k[0]), $k[1]) } catch { } }
    try { foreach ($rf in $store.GetRootFolder().Folders) { if ($rf.Name -eq 'Archive') { $folders += , @($rf, 'archive') } } } catch { }
    $seen = @{}
    foreach ($pair in $folders) {
      $fd = $pair[0]
      try {
        $items = $fd.Items.Restrict('@SQL=' + $filter)
        $items.Sort('[ReceivedTime]', $true)
        $n = 0
        $m = $items.GetFirst()
        while ($m -and $n -lt $per) {
          if ($m.Class -eq 43) {
            $mid = ''; try { $mid = [string]$m.PropertyAccessor.GetProperty($MSGID) } catch { }
            $key = if ($mid) { $mid } else { $m.EntryID }
            if (-not $seen.ContainsKey($key)) {
              $seen[$key] = 1
              $prev = ''; try { $prev = (([string]$m.Body) -replace '\s+', ' ').Trim() } catch { }
              if ($prev.Length -gt 160) { $prev = $prev.Substring(0, 160) }
              $atts = 0; try { $atts = $m.Attachments.Count } catch { }
              $out += [ordered]@{ mailbox = $mb; folder = $fd.Name; kind = $pair[1]; subject = [string]$m.Subject; from_name = [string]$m.SenderName
                from_email = (Smtp-Of $m); received_utc = (To-Utc $m.ReceivedTime); message_id = $mid; entry_id = $m.EntryID
                attachments = $atts; unread = [bool]$m.UnRead; preview = $prev }
              $n++
            }
          }
          $m = $items.GetNext()
        }
      } catch { Write-Log "find: a folder failed in one mailbox: $($_.Exception.Message)" }
    }
  }
  return @{ results = @($out) }
}
function Invoke-Tool([string]$Name, $ToolArgs) {
  Get-Outlook
  switch ($Name) {
    'restore_mail' { return Tool-RestoreMail $ToolArgs }
    'find_mail' { return Tool-FindMail $ToolArgs }
    # The page's Clear now button: the main loop runs the sweep as soon as this returns.
    'sweep_now' { $script:lastSweep = [datetime]::MinValue; return @{ queued = $true } }
    'send_unsub_mail' { return Tool-SendUnsubMail $ToolArgs }
    'travel_remove' { return Tool-TravelRemove $ToolArgs }
    'sweep_preview' { return Tool-SweepPreview $ToolArgs }
    'list_events' { return Tool-ListEvents $ToolArgs }
    'search_mail' { return Tool-SearchMail $ToolArgs }
    'get_thread' { return Tool-GetThread $ToolArgs }
    'create_draft' { return Tool-CreateDraft $ToolArgs }
    'send_mail' { return Tool-SendMail $ToolArgs }
    'create_event' { return Tool-CreateEvent $ToolArgs }
    default { throw "Unknown tool $Name" }
  }
}

if ($Test) {
  if (Test-Path $ConfigPath) { $script:cfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json }
  # -TestArgs @C:\path\args.json reads the arguments from a file.
  $json = if ($TestArgs.StartsWith('@')) { Get-Content -Raw -Encoding UTF8 $TestArgs.Substring(1) } else { $TestArgs }
  $r = Invoke-Tool $Test ($json | ConvertFrom-Json)
  $r | ConvertTo-Json -Depth 6
  return
}

# ------------------------------------------------------------------ loop
if (-not (Test-Path $ConfigPath)) { throw "Not installed. Run with -Install -Token <code> first." }
$script:cfg = Get-Content $ConfigPath -Raw | ConvertFrom-Json

# One copy at a time, however many triggers fire.
$mutex = New-Object Threading.Mutex($false, 'Local\OmniOutlookBridge')
if (-not $mutex.WaitOne(0)) { return }

$headers = @{ apikey = $script:cfg.anon_key; Authorization = "Bearer $($script:cfg.anon_key)" }
$rpc = $script:cfg.supabase_url.TrimEnd('/') + '/rest/v1/rpc/'

function Invoke-Rpc([string]$Fn, $Body) {
  $json = $Body | ConvertTo-Json -Depth 8 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  return Invoke-RestMethod -Method Post -Uri ($rpc + $Fn) -Headers $headers -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec 30 -UseBasicParsing
}

# A PC woken by the 7:35 timer goes back to sleep after ~2 unattended minutes,
# before the 7:47 weekday run. Telling Windows the system is in use, only in
# that window, keeps it up; outside it the PC sleeps as normal.
Add-Type -Namespace OmniBridge -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
function Stay-AwakeInMorning {
  $now = Get-Date
  $weekday = $now.DayOfWeek -ne 'Saturday' -and $now.DayOfWeek -ne 'Sunday'
  $mins = $now.Hour * 60 + $now.Minute
  # 7:35-8:30. ES_SYSTEM_REQUIRED resets the idle-sleep timer each poll.
  if ($weekday -and $mins -ge 455 -and $mins -le 510) { [void][OmniBridge.Power]::SetThreadExecutionState(0x00000001) }
}

# Weekdays 7:30-8:15: the morning brief's calls come first, so the long
# background passes (sender scan, waiting check, travel) wait until after.
function Test-BriefWindow {
  $now = Get-Date
  if ($now.DayOfWeek -eq 'Saturday' -or $now.DayOfWeek -eq 'Sunday') { return $false }
  $mins = $now.Hour * 60 + $now.Minute
  return ($mins -ge 450 -and $mins -le 495)
}

# Cleared mail: record first-hand what each email said, then move it to Trash.
# Records that could not be sent wait in sweep-pending.json for the next run.
$SweepPending = Join-Path $Dir 'sweep-pending.json'
$SWEEP_EVERY_MIN = 15
$ScanStamp = Join-Path $Dir 'scan-last.txt'
$PaymentStamp = Join-Path $Dir 'payment-last.txt'
$TravelStamp = Join-Path $Dir 'travel-last.txt'
$SWEEP_MAX_EMAILS = 30   # per run, so a backlog never blocks Claude's calls for long
$script:lastSweep = [datetime]::MinValue

function Send-SweepRecords($Items) {
  $all = @()
  if (Test-Path $SweepPending) { try { $all = @(Get-Content $SweepPending -Raw | ConvertFrom-Json) } catch { } }
  $all += @($Items)
  if (-not $all.Count) { return }
  try {
    $null = Invoke-Rpc 'mcp_bridge_sweep' @{ p_token = $script:cfg.token; p_items = $all }
    Remove-Item $SweepPending -ErrorAction SilentlyContinue
  } catch {
    ConvertTo-Json -InputObject $all -Depth 4 | Set-Content $SweepPending -Encoding UTF8
    Write-Log "sweep: record failed, kept $($all.Count) for retry: $($_.Exception.Message)"
  }
}

function Invoke-Sweep {
  if (-not $script:cfg.sweep_mailbox) { return }
  Get-Outlook
  $batch = @{}
  $moved = 0
  $kept = Get-Kept
  # The alert senders (LinkedIn, Slickdeals, Capital One) in both Gmail
  # accounts: Slickdeals turned out to flood the main Gmail, not the alerts one.
  # Work (Exchange) and iCloud are left to the user's own rules.
  $personal = @()
  for ($ai = 1; $ai -le $script:ns.Accounts.Count; $ai++) { $acc = $script:ns.Accounts.Item($ai); if ($acc.AccountType -ne 0 -and ([string]$acc.SmtpAddress) -like '*@gmail.com') { $personal += [string]$acc.SmtpAddress } }
  # Gmail accounts connected to Omni directly are cleared on the server; leave them be.
  $serverOwned = @()
  try { $serverOwned = @((Invoke-Rpc 'mcp_bridge_gmail_connected' @{ p_token = $script:cfg.token }) | ForEach-Object { [string]$_ }) } catch { Write-Log "sweep: connected list unavailable: $($_.Exception.Message)" }
  foreach ($mbox in $personal) {
  if ($serverOwned -contains $mbox.ToLower()) { continue }
  $store = $null
  try { $store = Get-StoreFor $mbox } catch { continue }
  $inbox = $store.GetDefaultFolder(6)
  $trash = $store.GetDefaultFolder(3)
  foreach ($src in $SWEEP_SOURCES) {
    # Collect first: moving items while walking a Restrict result skips some.
    $found = @()
    foreach ($m in $inbox.Items.Restrict('@SQL=' + $src.filter)) {
      $mid = ''
      try { $mid = [string]$m.PropertyAccessor.GetProperty($MSGID) } catch { }
      if ($mid -and $kept.ContainsKey($mid)) { continue }
      $found += , @($m, $mid)
      if ($found.Count -ge $SWEEP_MAX_EMAILS) { break }
    }
    foreach ($pair in $found) {
      if ($moved -ge $SWEEP_MAX_EMAILS) { break }
      $m = $pair[0]; $mid = $pair[1]
      try {
        $items = @(Parse-Alert $src.source $m)
        if ($src.source -eq 'capitalone') {
          # Each alert its own row, with what it actually says ("limit raised from $X to $Y").
          try { $facts = Get-Summary $m 'alert' } catch { Write-Log "sweep: alert summary failed, left in Inbox: $($_.Exception.Message)"; continue }
          foreach ($it in $items) { $it.item_key = 'msg:' + $(if ($mid) { $mid } else { $m.EntryID }); $it.detail = $facts }
        }
        $received = To-Utc $m.ReceivedTime
        $unr = [bool]$m.UnRead
        $inTrash = $m.Move($trash)
        $moved++
        foreach ($it in $items) {
          $key = $src.source + '|' + $it.item_key
          if ($batch.ContainsKey($key)) {
            $b = $batch[$key]; $b.count++; $b.unread = ($b.unread -or $unr)
            if ($received -gt $b.received) { $b.received = $received; $b.entry_id = $inTrash.EntryID; $b.message_id = $mid; $b.mailbox = $mbox }
          } else {
            $it.source = $src.source; $it.received = $received; $it.entry_id = $inTrash.EntryID; $it.message_id = $mid; $it.count = 1; $it.mailbox = $mbox; $it.unread = $unr
            $batch[$key] = $it
          }
        }
      } catch { Write-Log "sweep: skipped one $($src.source) email: $($_.Exception.Message)" }
    }
  }
  }   # each personal mailbox
  # The user's own rules: clear (record the subject) or summarize, any mailbox.
  # (PS 5.1's Invoke-RestMethod returns a JSON array as one object: unroll it.)
  $rules = @()
  try { $rules = @((Invoke-Rpc 'mcp_bridge_rules' @{ p_token = $script:cfg.token }) | ForEach-Object { $_ }) } catch { Write-Log "sweep: rules unavailable: $($_.Exception.Message)" }
  foreach ($rule in $rules) {
    if ($moved -ge $SWEEP_MAX_EMAILS) { break }
    $rmbox = [string]$rule.mailbox; if (-not $rmbox) { $rmbox = [string]$script:cfg.sweep_mailbox }
    if ($serverOwned -contains $rmbox.ToLower()) { continue }
    try {
      $rstore = Get-StoreFor ([string]$rule.mailbox)
      $rinbox = $rstore.GetDefaultFolder(6)
      $rtrash = $rstore.GetDefaultFolder(3)
      $found = @()
      # Summaries cost a Claude call each and are for what's arriving now, not a
      # sender's whole archive (a YLE rule once reached back to 2021): summarize
      # only unread mail from the last 30 days. Clear rules take everything from the sender.
      $ritems = $rinbox.Items
      if ($rule.action -eq 'summarize') { $ritems = $ritems.Restrict("[ReceivedTime] >= '" + (Jet-Date ((Get-Date).AddDays(-30))) + "' AND [UnRead] = True") }   # unread ones only: read mail stays where it is
      # Newest first: a new rule on a sender with years of mail must reach today's
      # unread ones on the first run, not after working through the archive.
      $rset = $ritems.Restrict('@SQL=' + (Sender-Filter ([string]$rule.sender)))
      $rset.Sort('[ReceivedTime]', $true)
      foreach ($m in $rset) {
        $mid = ''
        try { $mid = [string]$m.PropertyAccessor.GetProperty($MSGID) } catch { }
        if ($mid -and $kept.ContainsKey($mid)) { continue }
        $found += , @($m, $mid)
        if ($found.Count -ge $SWEEP_MAX_EMAILS) { break }
      }
      foreach ($pair in $found) {
        if ($moved -ge $SWEEP_MAX_EMAILS) { break }
        $m = $pair[0]; $mid = $pair[1]
        $summary = ''
        if ($rule.action -eq 'summarize') {
          # No summary, no move: it stays in the Inbox and is tried next run.
          try { $summary = Get-Summary $m } catch { Write-Log "sweep: summary failed, left in Inbox: $($_.Exception.Message)"; continue }
        }
        $received = To-Utc $m.ReceivedTime
        $subject = Clean-Line ([string]$m.Subject)
        $from = [string]$m.SenderName
        $unr = [bool]$m.UnRead
        $inTrash = $m.Move($rtrash)
        $moved++
        $key = 'msg:' + $(if ($mid) { $mid } else { $inTrash.EntryID })
        $kind = if ($rule.action -eq 'summarize') { 'summary' } else { 'cleared' }
        $batch[$kind + '|' + $key] = @{ source = $kind; item_key = $key; title = $(if ($subject) { $subject } else { '(no subject)' }); detail = $from
          extra = ''; url = ''; received = $received; entry_id = $inTrash.EntryID; message_id = $mid; count = 1
          mailbox = [string]$rule.mailbox; sender = [string]$rule.sender; summary = $summary; unread = $unr }
      }
    } catch { Write-Log "sweep: a rule failed: $($_.Exception.Message)" }
  }

  Send-SweepRecords @($batch.Values)
  if ($moved) { Write-Log "sweep: $moved emails to Trash, $($batch.Count) items recorded" }
  # A full run means more are waiting: come back in a minute, not fifteen.
  if ($moved -ge $SWEEP_MAX_EMAILS) { $script:lastSweep = (Get-Date).AddMinutes(1 - $SWEEP_EVERY_MIN) }
}

# Morning and evening: a Windows notification of what is waiting on the Cleared
# Mail page. The count is the page's own and keeps adding up until the user marks
# items seen there; nothing waiting means no notification. A PC that was off at
# the time catches up within four hours, then waits for the next one.
$ReviewStamp = Join-Path $Dir 'review-notified.txt'
$REVIEW_AT = @(8, 17)
$REVIEW_PAGE = 'https://claude.ai/artifact/BKCD6MEsE6unBm6PKGjA4v'
function Show-Toast([string]$Title, [string[]]$Lines, [string]$Url) {
  $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
  $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
  $esc = { param($s) [Security.SecurityElement]::Escape([string]$s) }
  $body = ($Lines | Where-Object { $_ } | Select-Object -First 2 | ForEach-Object { '<text>' + (& $esc $_) + '</text>' }) -join ''
  $xml = '<toast activationType="protocol" launch="' + (& $esc $Url) + '" duration="long"><visual><binding template="ToastGeneric"><text>' + (& $esc $Title) + '</text>' + $body + '</binding></visual>' +
    '<actions><action content="Review" activationType="protocol" arguments="' + (& $esc $Url) + '"/></actions></toast>'
  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument
  $doc.LoadXml($xml)
  $app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show((New-Object Windows.UI.Notifications.ToastNotification $doc))
}
function Invoke-ReviewNotice([switch]$Force) {
  $now = Get-Date
  $slot = $null
  foreach ($h in $REVIEW_AT) { $at = $now.Date.AddHours($h); if ($now -ge $at -and $now -lt $at.AddHours(4)) { $slot = $at } }
  if (-not $slot -and -not $Force) { return }
  $key = if ($slot) { $slot.ToString('yyyy-MM-dd HH') } else { 'forced' }
  if (-not $Force) {
    $last = ''; try { if (Test-Path $ReviewStamp) { $last = (Get-Content $ReviewStamp -Raw).Trim() } } catch { }
    if ($last -eq $key) { return }
    Set-Content $ReviewStamp $key -Encoding ASCII
  }
  $r = Invoke-Rpc 'mcp_bridge_review' @{ p_token = $script:cfg.token }
  if (-not $r -or [int]$r.total -le 0) { return }
  $label = @{ cleared = 'cleared'; summary = 'summarized'; linkedin = 'LinkedIn jobs'; capitalone = 'Capital One'; slickdeals = 'Slickdeals' }
  $parts = @($r.counts.PSObject.Properties | Sort-Object { [int]$_.Value } -Descending | ForEach-Object { "$($_.Value) $(if ($label[$_.Name]) { $label[$_.Name] } else { $_.Name })" })
  $lines = @($parts -join ', ')
  $top = @($r.top | ForEach-Object { $_ })
  if ($top.Count) { $lines += ([string]$top[0].title) }
  Show-Toast "Mail to review: $($r.total)" $lines $REVIEW_PAGE
  Write-Log "review notice: $($r.total) waiting"
}
Write-Log 'started'
$note = 'ok'
$failures = 0
while ($true) {
  Stay-AwakeInMorning
  try { Invoke-ReviewNotice } catch { Write-Log "review notice failed: $($_.Exception.Message)" }
  if (((Get-Date) - $script:lastSweep).TotalMinutes -ge $SWEEP_EVERY_MIN) {
    $script:lastSweep = Get-Date
    try { Invoke-Sweep } catch { Write-Log "sweep failed: $($_.Exception.Message)"; $script:ol = $null }
    try { Invoke-PaymentCheck } catch { Write-Log "payment check failed: $($_.Exception.Message)" }
    try { Invoke-JobEnrich } catch { Write-Log "job enrich failed: $($_.Exception.Message)" }
    # Travel: whenever new airline/agency email arrived since the last pass, and at least daily.
    $lastTravel = [datetime]::MinValue
    try { if (Test-Path $TravelStamp) { $lastTravel = [datetime]::Parse((Get-Content $TravelStamp -Raw).Trim()) } } catch { }
    $travelDue = ((Get-Date) - $lastTravel).TotalHours -ge 24
    if (-not $travelDue) { try { $travelDue = (New-TravelEmails $lastTravel) -gt 0 } catch { } }
    if ($travelDue -and -not (Test-BriefWindow)) {
      $stampAt = Get-Date
      try { Invoke-TravelSync; Set-Content $TravelStamp ($stampAt.ToString('o')) -Encoding ASCII } catch { Write-Log "travel sync failed: $($_.Exception.Message)" }
    }
    # Once a day: the sender scan behind the Unsubscribe / Delete / Summarize buttons.
    $lastScan = [datetime]::MinValue
    try { if (Test-Path $ScanStamp) { $lastScan = [datetime]::Parse((Get-Content $ScanStamp -Raw).Trim()) } } catch { }
    if (((Get-Date) - $lastScan).TotalHours -ge 24 -and -not (Test-BriefWindow)) {
      Set-Content $ScanStamp (Get-Date -Format o) -Encoding ASCII
      try { Get-Outlook; Invoke-SenderScan } catch { Write-Log "scan failed: $($_.Exception.Message)"; $script:ol = $null }
      try { Invoke-WaitingCheck } catch { Write-Log "waiting check failed: $($_.Exception.Message)" }
    }
  }
  try {
    $job = Invoke-Rpc 'mcp_bridge_poll' @{ p_token = $script:cfg.token; p_note = $note }
    $failures = 0
  } catch {
    $failures++
    if ($_.Exception.Message -match '28000|unknown bridge token|401') { Write-Log 'token refused; reinstall the bridge'; Start-Sleep -Seconds 300; continue }
    if ($failures -eq 1 -or $failures % 40 -eq 0) { Write-Log "poll failed: $($_.Exception.Message)" }
    Start-Sleep -Seconds ([math]::Min(30, 2 * $failures))
    continue
  }
  if (-not $job -or -not $job.id) {
    # Idle: keep the Outlook health note fresh for the server's error messages.
    try { Get-Outlook; $note = 'ok' } catch { $note = "Outlook isn't available: $($_.Exception.Message)".Substring(0, [math]::Min(190, "Outlook isn't available: $($_.Exception.Message)".Length)) }
    Start-Sleep -Milliseconds 1500
    continue
  }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $ok = $true
  try {
    $result = Invoke-Tool $job.tool $job.args
  } catch {
    $ok = $false
    $msg = $_.Exception.Message
    if ($msg -match '0x80010001|0x8001010A') { $msg = 'Outlook is busy (a dialog may be open). Try again in a moment.' }
    $result = @{ error = $msg }
    # A dead COM link is fixed by reconnecting on the next job.
    $script:ol = $null
  }
  try {
    $null = Invoke-Rpc 'mcp_bridge_finish' @{ p_token = $script:cfg.token; p_job = $job.id; p_ok = $ok; p_result = $result }
  } catch {
    Write-Log "finish failed for $($job.tool): $($_.Exception.Message)"
  }
  Write-Log ("{0} {1} in {2} ms" -f $job.tool, $(if ($ok) { 'ok' } else { 'error' }), $sw.ElapsedMilliseconds)
}
