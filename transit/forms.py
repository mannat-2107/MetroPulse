from django import forms
from django.contrib.auth.models import User
from django.contrib.auth.password_validation import validate_password
from transit.models import UserProfile, Bus

class RegisterForm(forms.Form):
    username = forms.CharField(max_length=150, widget=forms.TextInput(attrs={'class': 'w-full px-3 py-2 border rounded-md focus:ring-2 focus:ring-blue-500'}))
    first_name = forms.CharField(max_length=150, required=False, widget=forms.TextInput(attrs={'class': 'w-full px-3 py-2 border rounded-md focus:ring-2 focus:ring-blue-500'}))
    password = forms.CharField(widget=forms.PasswordInput(attrs={'class': 'w-full px-3 py-2 border rounded-md focus:ring-2 focus:ring-blue-500'}))
    role = forms.ChoiceField(choices=[('PASSENGER', 'Passenger'), ('DRIVER', 'Driver')], widget=forms.Select(attrs={'class': 'w-full px-3 py-2 border rounded-md focus:ring-2 focus:ring-blue-500'}))

    def clean_username(self):
        username = self.cleaned_data['username']
        if User.objects.filter(username=username).exists():
            raise forms.ValidationError("Username already taken.")
        return username

    def clean_password(self):
        password = self.cleaned_data['password']
        validate_password(password)
        return password

    def save(self):
        cd = self.cleaned_data
        user = User.objects.create_user(username=cd['username'], password=cd['password'], first_name=cd.get('first_name', ''))
        assigned = None
        if cd['role'] == 'DRIVER':
            assigned = Bus.objects.filter(assigned_drivers__isnull=True).first()
        UserProfile.objects.create(user=user, role=cd['role'], assigned_bus=assigned)
        return user
