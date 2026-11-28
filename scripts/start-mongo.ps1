# Starts the local MongoDB (data in D:\mongo-data) if it is not already running.
# Usage: powershell -ExecutionPolicy Bypass -File scripts\start-mongo.ps1
$port = 27017
if ((Test-NetConnection 127.0.0.1 -Port $port -WarningAction SilentlyContinue).TcpTestSucceeded) { Write-Host "MongoDB already running on $port"; exit 0 }
New-Item -ItemType Directory -Force D:\mongo-data | Out-Null
Start-Process -FilePath "C:\Program Files\MongoDB\Server\8.3\bin\mongod.exe" `
  -ArgumentList '--dbpath','D:\mongo-data','--bind_ip','127.0.0.1','--port',$port,'--logpath','D:\mongo-data\mongod.log' `
  -WindowStyle Hidden
Start-Sleep 6
if ((Test-NetConnection 127.0.0.1 -Port $port -WarningAction SilentlyContinue).TcpTestSucceeded) { Write-Host "MongoDB started on $port" } else { Write-Host "MongoDB failed to start - see D:\mongo-data\mongod.log"; exit 1 }
