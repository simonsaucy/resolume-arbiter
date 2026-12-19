-- Resolume Arbiter control for Q-SYS (Text Controller script)
--
-- Create a Text Controller with these controls:
--   Pro7, Lighting, Both, None   Button, Toggle, count 1   (owner select; lit = current owner)
--   Lock                         Button, Toggle, count 1
--   WaitForChange                Button, Toggle, count 1
--   Connected                    Indicator, LED, count 1
--   OwnerText                    Indicator, Text, count 1
--   Held                         Indicator, Text, count 1   (universes held until desk changes)
--   IP                           Text Box, count 1          (Arbiter Pi IP)
--   Port                         Text Box, count 1          (default 7200)

ArbiterSock = TcpSocket.New()   -- global on purpose: don't scope a TcpSocket locally
ArbiterSock.ReadTimeout = 0
ArbiterSock.WriteTimeout = 0
ArbiterSock.ReconnectTimeout = 5

local OWNER_BUTTONS = { PRO7 = "Pro7", LIGHTING = "Lighting", BOTH = "Both", NONE = "None" }

local function send(cmd)
  if ArbiterSock.IsConnected then ArbiterSock:Write(cmd .. "\r\n") end
end

local function setOwnerFeedback(owner)
  for name, ctl in pairs(OWNER_BUTTONS) do
    Controls[ctl].Boolean = (name == owner)
  end
  Controls.OwnerText.String = owner
end

local function handleLine(line)
  local key, val = line:match("^(%u+)%s*(.*)$")
  if key == "OWNER" then setOwnerFeedback(val)
  elseif key == "LOCKED" then Controls.Lock.Boolean = (val == "1")
  elseif key == "WAIT" then Controls.WaitForChange.Boolean = (val == "1")
  elseif key == "HELD" then Controls.Held.String = val
  elseif key == "ERR" then print("Arbiter error: " .. val)
  end
end

ArbiterSock.EventHandler = function(sock, evt, err)
  if evt == TcpSocket.Events.Connected then
    Controls.Connected.Boolean = true
    send("STATE")
  elseif evt == TcpSocket.Events.Data then
    local line = sock:ReadLine(TcpSocket.EOL.Any)
    while line do
      handleLine(line)
      line = sock:ReadLine(TcpSocket.EOL.Any)
    end
  else -- Reconnect, Closed, Error, Timeout
    Controls.Connected.Boolean = false
    -- don't keep showing an owner we can no longer confirm
    for _, ctl in pairs(OWNER_BUTTONS) do Controls[ctl].Boolean = false end
    Controls.OwnerText.String = "OFFLINE"
    if err then print("Arbiter socket: " .. tostring(err)) end
  end
end

-- Owner buttons act as radio buttons; real state comes back from the Pi
for name, ctl in pairs(OWNER_BUTTONS) do
  Controls[ctl].EventHandler = function()
    send("OWNER " .. name)
  end
end

Controls.Lock.EventHandler = function(c) send("LOCK " .. (c.Boolean and "1" or "0")) end
Controls.WaitForChange.EventHandler = function(c) send("WAIT " .. (c.Boolean and "1" or "0")) end

-- Keepalive so a dead link gets noticed
KeepAlive = Timer.New()
KeepAlive.EventHandler = function() send("PING") end
KeepAlive:Start(10)

local function connect()
  ArbiterSock:Disconnect()
  local ip = Controls.IP.String
  local port = tonumber(Controls.Port.String) or 7200
  if ip ~= "" then ArbiterSock:Connect(ip, port) end
end

Controls.IP.EventHandler = connect
Controls.Port.EventHandler = connect
connect()
