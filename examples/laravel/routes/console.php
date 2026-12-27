<?php

use Illuminate\Support\Facades\Schedule;

Schedule::command('logbird:deliver')->everyTenSeconds()->withoutOverlapping(5);
Schedule::command('logbird:prune')->daily();
